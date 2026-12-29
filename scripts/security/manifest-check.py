#!/usr/bin/env python3
"""Pod hardening and MCP exposure check of deploy/k8s/corenty. Exit 1 on any failure. Documented exceptions are listed here, with the reason."""
import sys, yaml, pathlib
root = pathlib.Path(__file__).resolve().parents[2] / 'deploy/k8s/corenty'
fails = []
def need(cond, msg):
    print(('ok   ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)

dep = next(d for d in yaml.safe_load_all((root/'deployment.yaml').read_text()) if d and d.get('kind') == 'Deployment')
pod = dep['spec']['template']['spec']
c = pod['containers'][0]
sc = c.get('securityContext', {})
need(pod.get('automountServiceAccountToken') is False, 'automountServiceAccountToken: false')
need(pod.get('securityContext', {}).get('seccompProfile', {}).get('type') == 'RuntimeDefault', 'seccompProfile RuntimeDefault')
need(sc.get('allowPrivilegeEscalation') is False, 'allowPrivilegeEscalation: false')
need(sc.get('capabilities', {}).get('drop') == ['ALL'], 'capabilities.drop: [ALL]')
# EXCEPTION (documented): the image starts as root so the entrypoint can chown the /data volume, then drops to a user with gosu.
# Therefore runAsNonRoot cannot be set, and exactly these capabilities are added back for chown and the privilege drop.
need(sorted(sc.get('capabilities', {}).get('add', [])) == ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'], 'only CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID added back (root entrypoint exception)')
need('runAsNonRoot' not in sc, 'runAsNonRoot not set (documented exception: root entrypoint chowns the volume)')
need(c.get('resources', {}).get('limits', {}).get('memory') is not None, 'memory limit set')
need(c.get('resources', {}).get('limits', {}).get('cpu') is not None, 'cpu limit set')
need(not any('hostPath' in v for v in pod.get('volumes', [])), 'no hostPath volume')
need(not pod.get('hostNetwork') and not pod.get('hostPID') and not pod.get('hostIPC'), 'no host namespaces')
need(not sc.get('privileged'), 'not privileged')
names = [e['name'] for e in c.get('env', [])]
need('MCP_HTTP_PORT' not in names and 'MCP_TOKENS' not in names, 'base deployment does not enable the MCP listener (opt-in overlay only)')
# no plaintext secret values in the manifest
for e in c.get('env', []):
    if any(k in e['name'] for k in ('PASSWORD', 'SECRET', 'KEY', 'TOKEN')):
        need('valueFrom' in e and 'value' not in e, f"{e['name']} comes from a Secret")

mcp = root.parent/'corenty-mcp'
svc = yaml.safe_load((mcp/'service.yaml').read_text())
need(svc['kind'] == 'Service' and svc['spec'].get('type', 'ClusterIP') == 'ClusterIP', 'MCP Service is ClusterIP')
need(all(p['port'] == 9100 for p in svc['spec']['ports']) and len(svc['spec']['ports']) == 1, 'MCP Service exposes only 9100')
for f in root.rglob('*.yaml'):
    for d in yaml.safe_load_all(f.read_text()):
        if not d: continue
        if d.get('kind') == 'Ingress':
            txt = yaml.dump(d)
            need('9100' not in txt and 'mcp' not in txt.lower(), f'{f.name}: no ingress routes MCP')
        if d.get('kind') == 'Service':
            need(d['spec'].get('type', 'ClusterIP') not in ('NodePort', 'LoadBalancer'), f"{f.name}: Service {d['metadata']['name']} is not NodePort/LoadBalancer")
np = yaml.safe_load((mcp/'networkpolicy.yaml').read_text())
need(np['kind'] == 'NetworkPolicy' and np['spec']['policyTypes'] == ['Ingress'], 'NetworkPolicy proposal restricts ingress to the MCP port')
ports = [p['port'] for r in np['spec']['ingress'] for p in r['ports']]
need(ports == [9100], 'NetworkPolicy ingress rule covers only 9100 (S3/admin ports are not touched by it)')
kz = yaml.safe_load((mcp/'kustomization.yaml').read_text())
need('service.yaml' in kz['resources'], 'overlay includes the Service')
sys.exit(1 if fails else 0)
