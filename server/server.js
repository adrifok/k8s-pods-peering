'use strict';

const https = require('https');
const fs    = require('fs');
const path  = require('path');
const os    = require('os');

const POD_NAME    = process.env.POD_NAME || os.hostname();
const CONFIG_FILE = process.env.CONFIG_FILE || '/config/config.json';

let currentConfig = null;
let pingTimer     = null;

function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  cfg.port         = cfg.port         || 8443;
  cfg.pingInterval = cfg.pingInterval || 60;
  cfg.peers        = cfg.peers        || [];
  return cfg;
}

function myCertPath(cfg) { return path.join(cfg.certDir, `${POD_NAME}-tls.crt`); }
function myKeyPath(cfg)  { return path.join(cfg.certDir, `${POD_NAME}-tls.key`); }

function readCreds(cfg) {
  return {
    ca:   fs.readFileSync(cfg.caFile),
    cert: fs.readFileSync(myCertPath(cfg)),
    key:  fs.readFileSync(myKeyPath(cfg)),
  };
}

function pingPeers(cfg, creds) {
  for (const peer of cfg.peers) {
    if (peer.startsWith(`${POD_NAME}.`)) continue; // skip self

    const [host, portStr] = peer.split(':');
    const req = https.request({
      hostname:           host,
      port:               parseInt(portStr, 10) || cfg.port,
      path:               '/ping',
      method:             'GET',
      ca:                 creds.ca,
      cert:               creds.cert,
      key:                creds.key,
      rejectUnauthorized: true,
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => process.stdout.write(`[${POD_NAME}] -> [${host}] ${body}`));
    });

    req.on('error', (err) => console.error(`[${POD_NAME}] -> [${host}] ERROR: ${err.message}`));
    req.end();
  }
}

function schedulePing(cfg, creds) {
  if (pingTimer) clearTimeout(pingTimer);
  function tick() {
    pingPeers(cfg, creds);
    pingTimer = setTimeout(tick, cfg.pingInterval * 1000);
  }
  pingTimer = setTimeout(tick, cfg.pingInterval * 1000);
  console.log(`[${POD_NAME}] pinging every ${cfg.pingInterval}s`);
}

// Poll config every 10s — picks up ConfigMap changes without restarting the pod
function startConfigPoller() {
  setInterval(() => {
    try {
      const fresh = loadConfig();
      const changed =
        JSON.stringify(fresh.peers) !== JSON.stringify(currentConfig.peers) ||
        fresh.pingInterval          !== currentConfig.pingInterval;

      if (changed) {
        currentConfig = fresh;
        console.log(`[${POD_NAME}] config reloaded — peers: ${fresh.peers.length}, interval: ${fresh.pingInterval}s`);
        schedulePing(currentConfig, readCreds(currentConfig));
      }
    } catch (err) {
      console.error(`[${POD_NAME}] config poll error: ${err.message}`);
    }
  }, 10_000);
}

function main() {
  currentConfig = loadConfig();
  const creds   = readCreds(currentConfig);

  // requestCert + rejectUnauthorized:false means we handle auth per-route,
  // so /healthz works for K8s probes without a client cert
  const server = https.createServer({
    ca:                 creds.ca,
    cert:               creds.cert,
    key:                creds.key,
    requestCert:        true,
    rejectUnauthorized: false,
  }, (req, res) => {
    if (req.method === 'GET' && req.url === '/ping') {
      if (!req.socket.authorized) {
        res.writeHead(401);
        res.end('mTLS required\n');
        return;
      }
      res.end('pong\n');
    } else if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200);
      res.end('ok\n');
    } else {
      res.writeHead(404);
      res.end('not found\n');
    }
  });

  server.listen(currentConfig.port, () => {
    console.log(`[${POD_NAME}] mTLS server on :${currentConfig.port}`);
  });

  schedulePing(currentConfig, creds);
  startConfigPoller();
}

main();
