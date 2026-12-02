import {fail, id, integer, list, object, text, unique} from '../core/input.js';
import type {Json} from '../core/input.js';
import type {Metric} from '../commission/agreement.js';

export type Reading = {name: string; unit: string; value: number};
export type Finding = {name: string; reason: 'below' | 'above'; actual: number; bound: number};

/** 按委托签署的检验项口径解析读数并计算超限结论（成品与在制品共用）。 */
export function readingsOf(body: Json, metrics: Metric[]): {readings: Reading[]; findings: Finding[]} {
  const readings = unique(list(body, 'readings', 30).map(value => {
    const row = object(value);
    return {name: id(row, 'name'), unit: text(row, 'unit', 30), value: integer(row, 'value', -1_000_000)};
  }), item => item.name).sort((a, b) => a.name.localeCompare(b.name));
  if (readings.length !== metrics.length) {
    fail('inspection_coverage', '检验记录必须对应委托中的全部检验项', 422);
  }
  const findings = metrics.flatMap<Finding>(metric => {
    const value = readings.find(item => item.name === metric.name);
    if (!value || value.unit !== metric.unit) {
      fail('inspection_metric', '检验项目或单位与签署的检验口径不符', 422);
    }
    if (value.value < metric.minimum) {
      return [{name: metric.name, reason: 'below', actual: value.value, bound: metric.minimum}];
    }
    if (value.value > metric.maximum) {
      return [{name: metric.name, reason: 'above', actual: value.value, bound: metric.maximum}];
    }
    return [];
  });
  return {readings, findings};
}
