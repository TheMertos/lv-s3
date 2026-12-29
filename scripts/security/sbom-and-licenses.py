#!/usr/bin/env python3
"""CycloneDX 1.5 SBOM and licence summary from package-lock.json (production dependencies only, offline).
Usage: sbom-and-licenses.py <package-lock.json> <out-dir>"""
import json, sys, pathlib, collections
lock = json.load(open(sys.argv[1])); out = pathlib.Path(sys.argv[2]); out.mkdir(parents=True, exist_ok=True)
comps, lic = [], collections.Counter(); missing = []
for path, p in lock.get('packages', {}).items():
    if not path or p.get('dev') or p.get('devOptional') and False: continue
    if p.get('dev'): continue
    name = path.split('node_modules/')[-1]; ver = p.get('version', '')
    l = p.get('license')
    if isinstance(l, dict): l = l.get('type')
    lic[l or 'UNKNOWN'] += 1
    if not l: missing.append(f'{name}@{ver}')
    c = {'type': 'library', 'name': name, 'version': ver, 'purl': f'pkg:npm/{name.replace("@","%40",1) if name.startswith("@") else name}@{ver}'}
    if l: c['licenses'] = [{'license': {'id' if len(l) < 25 and ' ' not in l else 'name': l}}]
    if p.get('integrity'): c['hashes'] = [{'alg': 'SHA-512' if p['integrity'].startswith('sha512') else 'SHA-1', 'content': p['integrity'].split('-', 1)[1]}]
    comps.append(c)
sbom = {'bomFormat': 'CycloneDX', 'specVersion': '1.5', 'version': 1, 'metadata': {'component': {'type': 'application', 'name': lock.get('name', 'lv-s3-backend'), 'version': lock.get('version', '')}}, 'components': comps}
(out/'sbom-backend.cdx.json').write_text(json.dumps(sbom, indent=1))
copyleft = [k for k in lic if k and any(x in k.upper() for x in ('GPL', 'AGPL', 'SSPL')) and 'LGPL' not in k.upper()]
lines = [f'components={len(comps)}', 'licences: ' + ', '.join(f'{k}={v}' for k, v in lic.most_common()), f'missing_licence_field={len(missing)} {missing[:10]}', f'copyleft_strong={copyleft}', 'PASS' if not copyleft else 'REVIEW']
(out/'licences-backend.txt').write_text('\n'.join(lines) + '\n'); print('\n'.join(lines))
