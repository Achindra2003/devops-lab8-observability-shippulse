// Pin every kubectl/helm call (ours and child processes) to the lab cluster, whatever the current
// kubectl context is: another kind cluster on the same machine switches it silently (a Lab 7 lesson).
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CLUSTER = 'shippulse-obs';

export function pinKubeconfig() {
  if (process.env.SHIPPULSE_KUBECONFIG_PINNED) return;
  const file = path.join(os.tmpdir(), `${CLUSTER}-kubeconfig`);
  fs.writeFileSync(file, execSync(`kind get kubeconfig --name ${CLUSTER}`, { encoding: 'utf8' }));
  process.env.KUBECONFIG = file;
  process.env.SHIPPULSE_KUBECONFIG_PINNED = '1';
}
