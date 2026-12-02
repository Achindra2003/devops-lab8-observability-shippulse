// Live-demo helper: break ShipPulse on purpose and watch Grafana, Prometheus and alert-sink react.
//   npm run chaos -- errors 0.5          50 % of shipments fail on every Pod
//   npm run chaos -- latency 1500 0.2    20 % of shipments take an extra 1.5 s
//   npm run chaos -- crash               crash one Pod (it restarts)
//   npm run chaos -- outage | restore    scale ShipPulse to 0 / back to 3
//   npm run chaos -- reset | status
import { appPods, chaos, podPost, resetChaos, sh } from './lib.js';

const [cmd = 'status', a, b] = process.argv.slice(2);
const show = (r) => console.log(`applied to ${r.applied}/${r.pods} Pods`);

switch (cmd) {
  case 'errors': show(chaos(`errorRate=${a ?? 0.5}`)); break;
  case 'latency': show(chaos(`latencyMs=${a ?? 1500}&latencyRate=${b ?? 0.2}`)); break;
  case 'crash': { const p = appPods()[0]; podPost(p, '/admin/crash'); console.log(`crashed ${p}`); break; }
  case 'outage': console.log(sh('kubectl -n shippulse scale deploy/shippulse --replicas=0')); break;
  case 'restore': console.log(sh('kubectl -n shippulse scale deploy/shippulse --replicas=3')); break;
  case 'reset': show(resetChaos()); break;
  case 'status':
    for (const p of appPods()) console.log(p, sh(`kubectl -n shippulse exec ${p} -c app -- wget -qO- http://127.0.0.1:3000/admin/chaos`));
    break;
  default: console.error(`unknown command ${cmd}`); process.exit(2);
}
