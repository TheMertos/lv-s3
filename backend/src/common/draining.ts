/**
 * Process wide "this instance is shutting down" flag. Readiness reports not-ready as soon as it is set, so the
 * load balancer stops sending new requests while requests that are already running are allowed to finish.
 */
let draining = false;

export function setDraining(value: boolean): void {
  draining = value;
}

export function isDraining(): boolean {
  return draining;
}
