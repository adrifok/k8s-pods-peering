# Simulated Peering

This project will simulate peering between http servers using a Kubernetes operator.

## before starting

- Docker
- kind — runs a local Kubernetes cluster inside Docker
  Install it here: https://kind.sigs.k8s.io/docs/user/quick-start/
- kubectl
- Node.js 20+


## how to run it

Create a local cluster

    kind create cluster --name luxor

Install operator dependencies

    cd operator && npm install && cd ..

Build the Docker images

    make build
    make kind-load

Deploy to the cluster

    make deploy

Start the operator
Leave this running in a terminal

    node operator/operator.js

The operator will notice the new LuxorMesh resource and create everything: certs and 3 pods named luxor-0 luxor-1 luxor-2

Watch the pods start

    kubectl get pods -l app=luxor -w

See them talking to each other

    make logs

something like...

    [luxor-0] -> [luxor-1.luxor.default.svc.cluster.local] pong
    [luxor-1] -> [luxor-2.luxor.default.svc.cluster.local] pong

Check the status

    make status


# Try scaling down from 3 pods to 1

kubectl patch luxormesh luxor --type=merge -p '{"spec":{"replicas":1}}'

The surviving pod stops pinging the removed ones on its own, no restart needed

Scale backed up

    kubectl patch luxormesh luxor --type=merge -p '{"spec":{"replicas":3}}'


# Clean up

    make clean
    kind delete cluster --name luxor


# how it works

The operator watches the LuxorMesh resource.
When detected, it creates pods, generates TLS certs, and writes the peer list to config.
Each pod runs a small HTTPS server and periodically pings its peers, logging responses.
All communication uses mTLS (fro both clients and servers); each pod has its own cert and trusts the same CA.
On scale changes, the operator updates config and pods reload without restart.



# things that could be improved

Cert rotation: certs are created once and never renewed
Running the operator inside the cluster as a pod instead of locally
Per-pod ping history in the status output with , for example: 'kubectl describe luxormesh luxor' so you can see at a glance which pod is failing pings without digging into individual pod logs.                                                                                                   
