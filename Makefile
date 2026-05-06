SERVER_IMAGE   ?= example-server:latest
OPERATOR_IMAGE ?= peermesh-operator:latest

.PHONY: all build kind-load deploy logs status clean

all: build kind-load deploy

build:
	docker build -f Dockerfile.server   -t $(SERVER_IMAGE)   .
	docker build -f Dockerfile.operator -t $(OPERATOR_IMAGE) .

kind-load:
	kind load docker-image $(SERVER_IMAGE)
	kind load docker-image $(OPERATOR_IMAGE)

deploy:
	kubectl apply -f config/crd.yaml
	kubectl apply -f config/rbac.yaml
	kubectl apply -f config/sample.yaml

logs:
	kubectl logs -l app=luxor -f --prefix

status:
	kubectl get peermesh luxor
	kubectl get pods -l app=luxor

clean:
	kubectl delete -f config/sample.yaml  --ignore-not-found
	kubectl delete -f config/rbac.yaml    --ignore-not-found
	kubectl delete -f config/crd.yaml     --ignore-not-found
