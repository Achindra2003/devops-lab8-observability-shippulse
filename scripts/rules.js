// Wrap a plain Prometheus rule file (the one promtool tests) into a PrometheusRule object, by text:
// the operator's spec is exactly the rule file's content, so one source file serves both.
import fs from 'node:fs';
import path from 'node:path';

export const RULE_FILES = ['monitoring/rules/shippulse.rules.yml', 'monitoring/rules/naive.rules.yml'];

export function prometheusRule(file, namespace = 'shippulse') {
  const name = path.basename(file).replace(/\.ya?ml$/, '').replace(/\./g, '-');
  const body = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trimEnd()
    .split('\n').map((l) => (l ? `  ${l}` : l)).join('\n');
  return `apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: ${name}
  namespace: ${namespace}
  labels:
    app: shippulse
spec:
${body}
`;
}

export const allPrometheusRules = () => RULE_FILES.map((f) => prometheusRule(f)).join('---\n');
