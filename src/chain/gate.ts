import type {Unit} from '../core/store.js';
import {fail} from '../core/input.js';
import type {Lot} from '../plant/lots.js';
import {chainBlocks} from './readiness.js';

/** 分段成品放行前的两阶段证据闸门：任一阻断项都不得放行。 */
export function assertSegmentRelease(tx: Unit, lot: Lot): void {
  const blockers = chainBlocks(tx, lot, tx.at);
  const first = blockers[0];
  if (first) {
    fail(first.code, first.message, 409);
  }
}
