'use strict';

const forge = require('node-forge');

function generateCA(name) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();

  cert.publicKey    = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date();
  cert.validity.notAfter  = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 10);

  const attrs = [
    { name: 'commonName',      value: `${name}-ca` },
    { name: 'organizationName', value: 'Luxor Tech' },
  ];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true },
  ]);

  cert.sign(keys.privateKey, forge.md.sha256.create());

  return {
    caCert: forge.pki.certificateToPem(cert),
    caKey:  forge.pki.privateKeyToPem(keys.privateKey),
  };
}

function generatePodCert(caCertPem, caKeyPem, podName, serviceName, namespace) {
  const caCert = forge.pki.certificateFromPem(caCertPem);
  const caKey  = forge.pki.privateKeyFromPem(caKeyPem);

  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();

  cert.publicKey    = keys.publicKey;
  cert.serialNumber = Date.now().toString(16);
  cert.validity.notBefore = new Date();
  cert.validity.notAfter  = new Date();
  cert.validity.notAfter.setFullYear(cert.validity.notAfter.getFullYear() + 1);

  cert.setSubject([{ name: 'commonName', value: podName }]);
  cert.setIssuer(caCert.subject.attributes);

  // SANs cover every DNS form the pod can be reached by inside the cluster
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
    { name: 'subjectAltName', altNames: [
      { type: 2, value: podName },
      { type: 2, value: `${podName}.${serviceName}` },
      { type: 2, value: `${podName}.${serviceName}.${namespace}.svc.cluster.local` },
      { type: 2, value: `${podName}.${serviceName}.${namespace}.svc` },
    ]},
  ]);

  cert.sign(caKey, forge.md.sha256.create());

  return {
    cert: forge.pki.certificateToPem(cert),
    key:  forge.pki.privateKeyToPem(keys.privateKey),
  };
}

module.exports = { generateCA, generatePodCert };
