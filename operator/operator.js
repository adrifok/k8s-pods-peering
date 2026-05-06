'use strict';

const k8s = require('@kubernetes/client-node');
const { generateCA, generatePodCert } = require('./certgen');

const GROUP   = 'peering.luxor.tech';
const VERSION = 'v1alpha1';
const PLURAL  = 'luxormeshes';

const kc = new k8s.KubeConfig();
kc.loadFromDefault(); // works with ~/.kube/config locally or service account in-cluster

const coreApi   = kc.makeApiClient(k8s.CoreV1Api);
const appsApi   = kc.makeApiClient(k8s.AppsV1Api);
const customApi = kc.makeApiClient(k8s.CustomObjectsApi);

// ---------- owner reference ----------
// Links every resource we create back to the PeerMesh CR.
// When the CR is deleted, K8s garbage-collects everything automatically.
function ownerRef(pm) {
  return {
    apiVersion:         `${GROUP}/${VERSION}`,
    kind:               'LuxorMesh',
    name:               pm.metadata.name,
    uid:                pm.metadata.uid,
    controller:         true,
    blockOwnerDeletion: true,
  };
}

// ---------- CA secret ----------

async function ensureCA(name, namespace, pm) {
  const secretName = `${name}-ca`;

  try {
    const res = await coreApi.readNamespacedSecret(secretName, namespace);
    const d   = res.body.data;
    return {
      caCert: Buffer.from(d['ca.crt'], 'base64').toString(),
      caKey:  Buffer.from(d['ca.key'], 'base64').toString(),
    };
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }

  console.log(`[operator] generating CA for "${name}"`);
  const { caCert, caKey } = generateCA(name);

  await coreApi.createNamespacedSecret(namespace, {
    metadata: { name: secretName, namespace, ownerReferences: [ownerRef(pm)] },
    data: {
      'ca.crt': Buffer.from(caCert).toString('base64'),
      'ca.key': Buffer.from(caKey).toString('base64'),
    },
  });

  return { caCert, caKey };
}

// ---------- pod certs secret ----------
// One secret holds certs for all pods.
// Each pod reads its own cert by its name (e.g. luxor-0-tls.crt).

async function ensurePodCerts(name, namespace, ca, replicas, pm) {
  const secretName = `${name}-certs`;
  let existing = null;

  try {
    existing = (await coreApi.readNamespacedSecret(secretName, namespace)).body;
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }

  const data = { 'ca.crt': Buffer.from(ca.caCert).toString('base64') };

  for (let i = 0; i < replicas; i++) {
    const podName = `${name}-${i}`;
    const crtKey  = `${podName}-tls.crt`;
    const keyKey  = `${podName}-tls.key`;

    if (existing?.data?.[crtKey]) {
      // reuse existing cert — don't rotate on every reconcile
      data[crtKey] = existing.data[crtKey];
      data[keyKey] = existing.data[keyKey];
      continue;
    }

    console.log(`[operator] generating cert for pod "${podName}"`);
    const podCert = generatePodCert(ca.caCert, ca.caKey, podName, name, namespace);
    data[crtKey]  = Buffer.from(podCert.cert).toString('base64');
    data[keyKey]  = Buffer.from(podCert.key).toString('base64');
  }

  if (!existing) {
    await coreApi.createNamespacedSecret(namespace, {
      metadata: { name: secretName, namespace, ownerReferences: [ownerRef(pm)] },
      data,
    });
  } else {
    existing.data = data;
    await coreApi.replaceNamespacedSecret(secretName, namespace, existing);
  }
}

// ---------- configmap ----------

async function ensureConfigMap(name, namespace, replicas, pingInterval, port, pm) {
  const cmName = `${name}-config`;

  const peers = Array.from({ length: replicas }, (_, i) =>
    `${name}-${i}.${name}.${namespace}.svc.cluster.local:${port}`
  );

  const configJson = JSON.stringify({ port, pingInterval, peers, certDir: '/certs', caFile: '/certs/ca.crt' }, null, 2);

  try {
    const res = (await coreApi.readNamespacedConfigMap(cmName, namespace)).body;
    if (res.data['config.json'] === configJson) return; // nothing changed
    res.data = { 'config.json': configJson };
    await coreApi.replaceNamespacedConfigMap(cmName, namespace, res);
    console.log(`[operator] updated ConfigMap "${cmName}"`);
  } catch (err) {
    if (err.statusCode !== 404) throw err;
    await coreApi.createNamespacedConfigMap(namespace, {
      metadata: { name: cmName, namespace, ownerReferences: [ownerRef(pm)] },
      data: { 'config.json': configJson },
    });
    console.log(`[operator] created ConfigMap "${cmName}"`);
  }
}

// ---------- headless service ----------
// Headless (clusterIP: None) so each pod gets its own DNS record.

async function ensureService(name, namespace, port, pm) {
  try {
    await coreApi.readNamespacedService(name, namespace);
    return;
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }

  await coreApi.createNamespacedService(namespace, {
    metadata: { name, namespace, ownerReferences: [ownerRef(pm)] },
    spec: {
      clusterIP: 'None',
      selector: { app: name },
      ports: [{ name: 'https', port, protocol: 'TCP' }],
    },
  });
  console.log(`[operator] created headless Service "${name}"`);
}

// ---------- statefulset ----------

function buildStatefulSet(name, namespace, replicas, image, port, pm) {
  return {
    metadata: { name, namespace, ownerReferences: [ownerRef(pm)] },
    spec: {
      replicas,
      serviceName:          name,
      podManagementPolicy:  'Parallel',
      selector:             { matchLabels: { app: name } },
      template: {
        metadata: { labels: { app: name } },
        spec: {
          securityContext: { runAsNonRoot: true, runAsUser: 65534 },
          containers: [{
            name:            'server',
            image,
            imagePullPolicy: 'IfNotPresent',
            ports:           [{ name: 'https', containerPort: port }],
            env: [{
              name:      'POD_NAME',
              valueFrom: { fieldRef: { fieldPath: 'metadata.name' } },
            }],
            volumeMounts: [
              { name: 'config', mountPath: '/config' },
              { name: 'certs',  mountPath: '/certs', readOnly: true },
            ],
            readinessProbe: {
              httpGet:             { path: '/healthz', port, scheme: 'HTTPS' },
              initialDelaySeconds: 5,
              periodSeconds:       10,
            },
            resources: {
              requests: { cpu: '10m',  memory: '32Mi' },
              limits:   { cpu: '100m', memory: '64Mi' },
            },
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem:   true,
            },
          }],
          volumes: [
            { name: 'config', configMap: { name: `${name}-config` } },
            { name: 'certs',  secret:    { secretName: `${name}-certs` } },
          ],
        },
      },
    },
  };
}

async function ensureStatefulSet(name, namespace, replicas, image, port, pm) {
  const desired = buildStatefulSet(name, namespace, replicas, image, port, pm);

  try {
    const res      = (await appsApi.readNamespacedStatefulSet(name, namespace)).body;
    const sameSize = res.spec.replicas === replicas;
    const sameImg  = res.spec.template.spec.containers[0].image === image;
    if (sameSize && sameImg) return;

    res.spec.replicas                             = replicas;
    res.spec.template.spec.containers[0].image   = image;
    await appsApi.replaceNamespacedStatefulSet(name, namespace, res);
    console.log(`[operator] updated StatefulSet "${name}" → ${replicas} replicas`);
  } catch (err) {
    if (err.statusCode !== 404) throw err;
    await appsApi.createNamespacedStatefulSet(namespace, desired);
    console.log(`[operator] created StatefulSet "${name}"`);
  }
}

// ---------- status ----------

async function updateStatus(name, namespace, totalPeers) {
  try {
    const sts        = (await appsApi.readNamespacedStatefulSet(name, namespace)).body;
    const readyPeers = sts.status?.readyReplicas || 0;

    await customApi.patchNamespacedCustomObjectStatus(
      GROUP, VERSION, namespace, PLURAL, name,
      { status: { readyPeers, totalPeers } },
      undefined, undefined, undefined,
      { headers: { 'Content-Type': 'application/merge-patch+json' } }
    );
  } catch (err) {
    console.error(`[operator] status update failed: ${err.message}`);
  }
}

// ---------- reconcile ----------

async function reconcile(pm) {
  const { name, namespace } = pm.metadata;
  const { replicas, pingInterval, image, port = 8443 } = pm.spec;

  console.log(`[operator] reconciling "${name}" — replicas: ${replicas}, interval: ${pingInterval}s`);

  const ca = await ensureCA(name, namespace, pm);
  await ensurePodCerts(name, namespace, ca, replicas, pm);
  await ensureConfigMap(name, namespace, replicas, pingInterval, port, pm);
  await ensureService(name, namespace, port, pm);
  await ensureStatefulSet(name, namespace, replicas, image, port, pm);
  await updateStatus(name, namespace, replicas);
}

// ---------- watch loop ----------

async function startWatch() {
  const watch = new k8s.Watch(kc);
  console.log('[operator] watching LuxorMesh resources...');

  await watch.watch(
    `/apis/${GROUP}/${VERSION}/${PLURAL}`,
    {},
    async (type, obj) => {
      if (type === 'ADDED' || type === 'MODIFIED') {
        try {
          await reconcile(obj);
        } catch (err) {
          console.error(`[operator] reconcile error for "${obj.metadata.name}": ${err.message}`);
        }
      } else if (type === 'DELETED') {
        console.log(`[operator] "${obj.metadata.name}" deleted — K8s GC handles cleanup`);
      }
    },
    (err) => {
      if (err) console.error(`[operator] watch error: ${err.message}`);
      console.log('[operator] restarting watch in 5s...');
      setTimeout(startWatch, 5000);
    }
  );
}

startWatch().catch(console.error);
