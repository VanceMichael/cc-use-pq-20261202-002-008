import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptWipBody, back2Address, back2Terms, backAddress, backTerms, brandAddress,
  chainHappyPath, confirmHandoverBody, createChainSegment, handoverBody, labelFor,
  lotTrace, register, registerChain, segmentedLotBody, signAgreementFor, wipBody,
  wipLabBody, bench, label, release, terms,
} from './harness.js';
import type {Bench} from './harness.js';
import type {Segment} from '../src/chain/segment.js';
import type {WipBatch, WipInspection} from '../src/chain/wip.js';
import type {Handover} from '../src/chain/handover.js';
import type {Lot, PackagingProof} from '../src/plant/lots.js';
import type {Inspection} from '../src/plant/clearance.js';

async function wipRev(h: Bench, id = 'W1', actor: 'brand' | 'front' = 'brand'): Promise<number> {
  return (await h.get<{wip: WipBatch}>('/desk/wip/' + id, actor)).wip.revision;
}

function frontChainTerms() {
  return {
    product: '谷物脆片在制品', category: 'semi-cereal', brandPermit: 'permit-chain-brand',
    plantPermit: 'permit-front', validFrom: terms.validFrom, validUntil: terms.validUntil,
    maxUnits: 2000,
    metrics: [{name: 'wip-mass', unit: 'kg', minimum: 10, maximum: 500},
      {name: 'wip-moisture', unit: 'percent', minimum: 2, maximum: 12}],
  };
}

function labBodyLike(h: Bench, lot: Lot, version: number, key: string) {
  return {
    lot: lot.id, version, inspection: key, report: 'document-' + key, collectedAt: h.at(),
    readings: [{name: 'net-mass', unit: 'g', value: 155}, {name: 'seal-check', unit: 'score', value: 10}],
  };
}
function packingLike(h: Bench, lot: Lot, version: number, key: string) {
  return {
    lot: lot.id, version, proof: key, printRun: 'print-' + key,
    artworkFingerprint: lot.artworkFingerprint,
    printed: lot.produced + 10, applied: lot.produced, destroyed: 4, retained: 6,
    witnessedAt: h.at(), statement: '实贴数量及剩余标签经清点',
  };
}
function releaseLike(lot: Lot, version: number, inspection: Inspection, packing: PackagingProof) {
  return {lot: lot.id, version, inspection: inspection.id,
    inspectionFingerprint: inspection.fingerprint, packagingProof: packing.id};
}

/** 搭好分段链条到“WIP 已验收、交接已部分签收”，返回关键实体。 */
async function chainToReceipt(h: Bench, opts: {secondBack?: boolean; w1Qty?: number; sent?: number;
  accepted?: number; refused?: number; reason?: string} = {}) {
  await register(h);
  await registerChain(h, opts.secondBack ?? false);
  const fc = await signAgreementFor(h, 'F1', 'front-mill', 'front', frontChainTerms());
  const bc = await signAgreementFor(h, 'B1', 'pack-mill', 'back', backTerms);
  const art = await labelFor(h, bc, 'mark-back', '北厂成品分装厂', backAddress, 'back');
  const segment = await createChainSegment(h, fc, bc);
  h.advance();
  const w1Qty = opts.w1Qty ?? 100;
  const wip = await h.command<WipBatch>('front', 'open-wip', wipBody(h, segment, 'W1', w1Qty));
  h.advance();
  const wi1 = await h.command<WipInspection>('frontLab', 'record-wip-inspection',
    wipLabBody(h, wip, 1, 'WI1'));
  const accepted = await h.command<WipBatch>('front', 'accept-wip',
    acceptWipBody(wip, 2, wi1));
  const sent = opts.sent ?? 60;
  const handover = await h.command<Handover>('frontStore', 'create-handover',
    handoverBody(h, segment, [{wip: 'W1', qty: sent, version: accepted.revision}], 'H1'));
  h.advance();
  const acceptedQty = opts.accepted ?? 50;
  const refusedQty = opts.refused ?? (sent - acceptedQty);
  const receiptBody = confirmHandoverBody(h, handover, [{wip: 'W1', accepted: acceptedQty,
    refused: refusedQty, reason: opts.reason ?? '车厢受潮，部分在制品结块，不符合可用状态'}]);
  const confirmed = await h.command<Handover>('backStore', 'confirm-handover', receiptBody);
  return {segment, fc, bc, art, wip: accepted, wi1, handover, confirmed, receiptBody};
}

test('分段主链路：一箱成品可回查两段证据，标签核对实际后厂，普通批次照常办理', async t => {
  const h = await bench();
  t.after(h.dispose);
  const ctx = await chainHappyPath(h);
  assert.equal(ctx.released.disposition, 'released');
  assert.equal(ctx.released.segmentId, 'SEG1');
  assert.deepEqual(ctx.released.wipUses?.map(u => [u.handover, u.wip, u.qty]), [['H1', 'W1', 40]]);
  assert.equal(ctx.released.wipUses?.[0]?.evidence.inspection, 'WI1');

  // 品牌在成品台账中看到完整两段链条与放行分诊。
  const trace = await h.get<{chain: {status: {releaseable: boolean; blockers: unknown[]};
    label: {matches: boolean; approved: boolean; actualPlant: {id: string; address: string}};
    uses: Array<{wip: {id: string}; snapshotInspection: {id: string}; revisionState: string}>}}>(
    '/desk/lot/B1', 'brand');
  assert.equal(trace.chain.status.releaseable, true);
  assert.deepEqual(trace.chain.status.blockers, []);
  assert.equal(trace.chain.label.matches, true);
  assert.equal(trace.chain.label.approved, true);
  assert.equal(trace.chain.label.actualPlant.id, 'pack-mill');
  assert.equal(trace.chain.label.actualPlant.address, backAddress);
  assert.equal(trace.chain.uses[0]?.wip.id, 'W1');
  assert.equal(trace.chain.uses[0]?.snapshotInspection.id, 'WI1');

  // 独立的一箱回查入口对品牌、前厂、后厂开放，对无关厂关闭。
  const box = await h.get<{chain: {segment: Segment}}>('/desk/chain-lot/B1', 'brand');
  assert.equal(box.chain.segment.id, 'SEG1');
  const frontBox = await h.get<{lot: {plant: string}}>('/desk/chain-lot/B1', 'front');
  assert.equal(frontBox.lot.plant, 'pack-mill');
  await h.get('/desk/chain-lot/B1', 'back');
  assert.equal((await h.call('/desk/chain-lot/B1', 'back2')).status, 404);
  assert.equal((await h.call('/desk/lot/B1', 'front')).status, 404);

  // 岗位工作台汇总本厂相关的在制品、交接与分段成品。
  const workBrand = await h.get<{wip: Array<{wip: string}>; handovers: Array<{id: string}>;
    lots: Array<{id: string; status: {releaseable: boolean}}>}>('/desk/chain-work', 'brand');
  assert.ok(workBrand.wip.some(row => row.wip === 'W1'));
  assert.ok(workBrand.handovers.some(row => row.id === 'H1'));
  assert.ok(workBrand.lots.some(row => row.id === 'B1' && row.status.releaseable === true));
  const workFront = await h.get<{handovers: Array<{id: string}>; lots: Array<{id: string}>}>(
    '/desk/chain-work', 'front');
  assert.ok(workFront.handovers.some(row => row.id === 'H1'));
  assert.ok(workFront.lots.some(row => row.id === 'B1'));
  const workBack = await h.get<{handovers: Array<{id: string; awaitingConfirmation: boolean}>}>(
    '/desk/chain-work', 'backStore');
  assert.ok(workBack.handovers.some(row => row.id === 'H1' && row.awaitingConfirmation === false));

  // 消费者公开追溯显示最终包装上的已批准后厂主体与地点，不暴露前厂。
  const pub = await h.get<{label: {lines: string[]}; advice: string}>('/trace/lot/B1');
  assert.ok(pub.label.lines[1]?.includes('北厂成品分装厂'));
  assert.ok(pub.label.lines[1]?.includes(backAddress));
  assert.ok(!pub.label.lines.join('').includes('西厂前段加工厂'));

  // 同一品牌的普通单厂批次（A1/mill）仍按原流程办理，且不带分段字段。
  const ordinaryContract = await signAgreementFor(h, 'A1', 'mill', 'plant', terms);
  const ordinaryArt = await label(h, ordinaryContract.id, 'mark-ordinary');
  const ordinary = await release(h, {contract: ordinaryContract, artwork: ordinaryArt}, 'ORD1', 'S9');
  assert.equal(ordinary.disposition, 'released');
  assert.equal(ordinary.segmentId, undefined);
  assert.equal(ordinary.wipUses, undefined);
  const ordinaryTrace = await lotTrace(h, 'ORD1');
  assert.equal(ordinaryTrace.lot.segmentId, undefined);
  assert.equal((await h.get<{lot: string}>('/trace/lot/ORD1')).lot, 'ORD1');
  void brandAddress;
});

test('部分不符按实际可用量签收并保留拒收理由，后厂只能耗用未用数量', async t => {
  const h = await bench();
  t.after(h.dispose);
  const ctx = await chainToReceipt(h, {w1Qty: 60, sent: 60, accepted: 50, refused: 10});

  // 交接回执逐行保留可用、拒收、短少与理由。
  const handover = await h.get<Handover & {lines: Array<{receipt: {accepted: number; refused: number;
    reason?: string; short: number} | null}>}>('/desk/handover/H1', 'backStore');
  assert.equal(handover.state, 'confirmed');
  assert.equal(handover.lines[0]?.receipt?.accepted, 50);
  assert.equal(handover.lines[0]?.receipt?.refused, 10);
  assert.equal(handover.lines[0]?.receipt?.short, 0);
  assert.match(handover.lines[0]?.receipt?.reason ?? '', /受潮/);
  const frontView = await h.get<Handover>('/desk/handover/H1', 'frontStore');
  assert.equal(frontView.receipt?.code, 'receipt-H1');

  // 精确用掉 50 可用量可以登记。
  h.advance();
  const b1 = await h.command<Lot>('back', 'open-lot',
    segmentedLotBody(h, ctx.bc, ctx.art, ctx.segment, [{handover: 'H1', wip: 'W1', qty: 50}], 'B1', 50));
  assert.equal(b1.wipUses?.[0]?.qty, 50);

  // 再用 1 即超过该签收行剩余（50-50=0）；单次 51 同样被拒。
  await h.rejected('back', 'open-lot',
    segmentedLotBody(h, ctx.bc, ctx.art, ctx.segment, [{handover: 'H1', wip: 'W1', qty: 1}], 'B2', 1),
    409, 'wip_quantity');
  await h.rejected('back', 'open-lot',
    segmentedLotBody(h, ctx.bc, ctx.art, ctx.segment, [{handover: 'H1', wip: 'W1', qty: 51}], 'B9', 1),
    409, 'wip_quantity');

  // 未确认的交接不能投用：另一个在制品批次 H2 在途。
  h.advance();
  const w2 = await h.command<WipBatch>('front', 'open-wip', wipBody(h, ctx.segment, 'W2', 20));
  h.advance();
  const wi2 = await h.command<WipInspection>('frontLab', 'record-wip-inspection',
    wipLabBody(h, w2, 1, 'WI2', 120, 5));
  const w2Accepted = await h.command<WipBatch>('front', 'accept-wip', acceptWipBody(w2, 2, wi2));
  const h2 = await h.command<Handover>('frontStore', 'create-handover',
    handoverBody(h, ctx.segment, [{wip: 'W2', qty: 20, version: w2Accepted.revision}], 'H2', 'docket-H2'));
  await h.rejected('back', 'open-lot',
    segmentedLotBody(h, ctx.bc, ctx.art, ctx.segment, [{handover: 'H2', wip: 'W2', qty: 5}], 'B3', 5),
    409, 'handover_not_confirmed');
  await h.command('backStore', 'confirm-handover',
    confirmHandoverBody(h, h2, [{wip: 'W2', accepted: 20, refused: 0}], 'receipt-H2'));
  const b3 = await h.command<Lot>('back', 'open-lot',
    segmentedLotBody(h, ctx.bc, ctx.art, ctx.segment, [{handover: 'H2', wip: 'W2', qty: 20}], 'B3', 20));
  assert.equal(b3.id, 'B3');

  // 现场证据不可由对方厂替代：前厂不能确认后厂回执，后厂不能创建前厂交付。
  const h1After = await h.get<Handover>('/desk/handover/H1', 'frontStore');
  await h.rejected('frontStore', 'confirm-handover',
    confirmHandoverBody(h, h1After, [{wip: 'W1', accepted: 1, refused: 0}], 'again'),
    404, 'not_found');
  await h.rejected('backStore', 'create-handover',
    handoverBody(h, ctx.segment, [{wip: 'W1', qty: 1}], 'HX'), 404, 'not_found');
  // 后厂质量岗不能登记前厂在制品检验。
  await h.rejected('backLab', 'record-wip-inspection',
    wipLabBody(h, ctx.wip, await wipRev(h), 'WI-X'), 404, 'not_found');
});

test('前厂返工隔离只保留未使用在制品，已分装批次保留实物与当时检查快照', async t => {
  const h = await bench();
  t.after(h.dispose);
  const ctx = await chainHappyPath(h);

  // 新增 W3：产 40，交接 30，后厂签收 30 并先用掉 10（B3 开批）。
  h.advance();
  const w3 = await h.command<WipBatch>('front', 'open-wip', wipBody(h, ctx.segment, 'W3', 40));
  h.advance();
  const wi3 = await h.command<WipInspection>('frontLab', 'record-wip-inspection',
    wipLabBody(h, w3, 1, 'WI3', 200, 7));
  const w3a = await h.command<WipBatch>('front', 'accept-wip', acceptWipBody(w3, 2, wi3));
  const h3 = await h.command<Handover>('frontStore', 'create-handover',
    handoverBody(h, ctx.segment, [{wip: 'W3', qty: 30, version: w3a.revision}], 'H3', 'docket-H3'));
  h.advance();
  await h.command<Handover>('backStore', 'confirm-handover',
    confirmHandoverBody(h, h3, [{wip: 'W3', accepted: 30, refused: 0}], 'receipt-H3'));
  h.advance();
  const b3 = await h.command<Lot>('back', 'open-lot',
    segmentedLotBody(h, ctx.backContract, ctx.backArtwork, ctx.segment,
      [{handover: 'H3', wip: 'W3', qty: 10}], 'B3', 10));

  // 前厂对 W3 剩余 30（40-已用10）登记返工隔离，留待处置。
  const w3RevNow = await wipRev(h, 'W3', 'front');
  const hold = await h.command<{id: string; revision: number}>('front', 'hold-wip', {
    wip: 'W3', version: w3RevNow, hold: 'WH3', units: 30,
    reason: '前段返工时该批尚未使用的在制品全部留待处置',
  });
  assert.equal(hold.id, 'WH3');
  const w3View = await h.get<{balance: {held: number; freeToHold: number; availableAtBack: number};
    holds: Array<{units: number; reason: string; lifted?: unknown}>;
    usedBy: Array<{lot: string; uses: Array<{handover: string; qty: number}>}>}>('/desk/wip/W3', 'brand');
  assert.equal(w3View.balance.held, 30);
  assert.equal(w3View.balance.freeToHold, 0);
  assert.equal(w3View.holds[0]?.reason, '前段返工时该批尚未使用的在制品全部留待处置');
  assert.deepEqual(w3View.usedBy.map(row => [row.lot, row.uses[0]?.qty]), [['B3', 10]]);

  // 隔离量不能再投用：全局数量账拦截。
  await h.rejected('back', 'open-lot',
    segmentedLotBody(h, ctx.backContract, ctx.backArtwork, ctx.segment,
      [{handover: 'H3', wip: 'W3', qty: 1}], 'B4', 1), 409, 'wip_reserved');
  // 隔离量也不能再交付。
  await h.rejected('frontStore', 'create-handover',
    handoverBody(h, ctx.segment, [{wip: 'W3', qty: 1}], 'H4', 'docket-H4'),
    409, 'handover_quantity');
  // 隔离数量超过未使用余量被拒（version 是在制品批次的乐观版本）。
  await h.rejected('front', 'hold-wip', {
    wip: 'W3', version: await wipRev(h, 'W3', 'front'), hold: 'WH4', units: 1, reason: '重复隔离',
  }, 409, 'wip_hold_exceeds');

  // 已完成分装的 B1 仍可回查具体实物行与分装当时的检查（快照不随后续变化）。
  const box = await h.get<{chain: {uses: Array<{wip: {id: string}; qty: number;
    snapshotInspection: {id: string}; handover: {id: string}}>}}>('/desk/chain-lot/B1', 'brand');
  assert.deepEqual(box.chain.uses.map(u => [u.wip.id, u.qty, u.handover.id, u.snapshotInspection.id]),
    [['W1', 40, 'H1', 'WI1']]);

  // 隔离之前已耗用的 B3 不受隔离影响，补齐后段检验包装仍可放行。
  h.advance();
  const b3Rev = (await lotTrace(h, 'B3')).lot.revision;
  const insp3 = await h.command<Inspection>('backLab', 'record-inspection', labBodyLike(h, b3, b3Rev, 'back-lab-B3'));
  const pack3 = await h.command<PackagingProof>('back', 'check-packaging', packingLike(h, b3, b3Rev + 1, 'proof-B3'));
  const released3 = await h.command<Lot>('brand', 'release-lot',
    releaseLike(b3, b3Rev + 2, insp3, pack3));
  assert.equal(released3.disposition, 'released');
});

test('更换后段工厂：旧厂凭据保留可见，新厂数量在其交接确认后才变化', async t => {
  const h = await bench();
  t.after(h.dispose);
  await register(h);
  await registerChain(h, true);
  const fc = await signAgreementFor(h, 'F1', 'front-mill', 'front', frontChainTerms());
  const bc1 = await signAgreementFor(h, 'B1', 'pack-mill', 'back', backTerms);
  const art1 = await labelFor(h, bc1, 'mark-back', '北厂成品分装厂', backAddress, 'back');
  const seg1 = await createChainSegment(h, fc, bc1, 'SEG1', 'F1', 'B1');

  h.advance();
  const w1 = await h.command<WipBatch>('front', 'open-wip', wipBody(h, seg1, 'W1', 100));
  h.advance();
  const wi1 = await h.command<WipInspection>('frontLab', 'record-wip-inspection', wipLabBody(h, w1, 1, 'WI1'));
  const w1a = await h.command<WipBatch>('front', 'accept-wip', acceptWipBody(w1, 2, wi1));
  const h1 = await h.command<Handover>('frontStore', 'create-handover',
    handoverBody(h, seg1, [{wip: 'W1', qty: 60, version: w1a.revision}], 'H1'));
  h.advance();
  await h.command<Handover>('backStore', 'confirm-handover',
    confirmHandoverBody(h, h1, [{wip: 'W1', accepted: 50, refused: 10, reason: '首批少量不符'}]));
  h.advance();
  const b1 = await h.command<Lot>('back', 'open-lot',
    segmentedLotBody(h, bc1, art1, seg1, [{handover: 'H1', wip: 'W1', qty: 40}], 'B1', 40));
  h.advance();
  const b1Insp = await h.command<Inspection>('backLab', 'record-inspection', labBodyLike(h, b1, 1, 'back-lab-B1'));
  const b1Pack = await h.command<PackagingProof>('back', 'check-packaging', packingLike(h, b1, 2, 'proof-B1'));
  await h.command<Lot>('brand', 'release-lot', releaseLike(b1, 3, b1Insp, b1Pack));

  // 更换后段厂：与第二分装厂签新委托、新标签、新分段关系（前段 F1 不变）。
  const bc2 = await signAgreementFor(h, 'B2', 'pack-mill-2', 'back2', back2Terms);
  const art2 = await labelFor(h, bc2, 'mark-back2', '东城替换分装厂', back2Address, 'back2');
  const seg2 = await createChainSegment(h, fc, bc2, 'SEG2', 'F1', 'B2');

  // 新厂在交接确认前没有任何可用在制品。
  assert.deepEqual(await h.get<unknown[]>('/desk/wips', 'back2'), []);
  const segList = await h.get<Array<{id: string; backPlant: string}>>('/desk/segments', 'back2');
  assert.deepEqual(segList.map(s => s.id), ['SEG2']);
  h.advance();
  const h2 = await h.command<Handover>('frontStore', 'create-handover',
    handoverBody(h, seg2, [{wip: 'W1', qty: 40}], 'H2', 'docket-H2'));
  await h.rejected('back2', 'open-lot',
    segmentedLotBody(h, bc2, art2, seg2, [{handover: 'H2', wip: 'W1', qty: 20}], 'B2', 20),
    409, 'handover_not_confirmed');

  h.advance();
  const h2ReceiptBody = confirmHandoverBody(h, h2,
    [{wip: 'W1', accepted: 30, refused: 10, reason: '新厂验收发现外箱破损'}], 'receipt-H2');
  const h2Confirmed = await h.command<Handover>('back2Store', 'confirm-handover',
    h2ReceiptBody, 'confirm-H2-key');
  const wips2 = await h.get<Array<{wip: string; balance: {availableAtBack: number}}>>('/desk/wips', 'back2');
  assert.equal(wips2[0]?.wip, 'W1');
  assert.equal(wips2[0]?.balance.availableAtBack, 30);

  const b2 = await h.command<Lot>('back2', 'open-lot',
    segmentedLotBody(h, bc2, art2, seg2, [{handover: 'H2', wip: 'W1', qty: 20}], 'B2', 20));
  await h.rejected('back2', 'open-lot',
    segmentedLotBody(h, bc2, art2, seg2, [{handover: 'H2', wip: 'W1', qty: 11}], 'B2X', 11),
    409, 'wip_quantity');
  h.advance();
  const b2Insp = await h.command<Inspection>('back2Lab', 'record-inspection', labBodyLike(h, b2, 1, 'back2-lab-B2'));
  const b2Pack = await h.command<PackagingProof>('back2', 'check-packaging', packingLike(h, b2, 2, 'proof-B2'));
  const b2Released = await h.command<Lot>('brand', 'release-lot', releaseLike(b2, 3, b2Insp, b2Pack));
  assert.equal(b2Released.disposition, 'released');

  // 旧厂凭据全部保留且旧厂仍可查；新厂看不到旧厂交接与旧成品。
  assert.equal((await h.get<Handover>('/desk/handover/H1', 'back')).id, 'H1');
  assert.equal((await h.get<{chain: unknown}>('/desk/chain-lot/B1', 'back')).chain !== undefined, true);
  assert.equal((await h.call('/desk/handover/H1', 'back2')).status, 404);
  assert.equal((await h.call('/desk/chain-lot/B1', 'back2')).status, 404);
  assert.equal((await h.get<{chain: {segment: Segment}}>('/desk/chain-lot/B2', 'front')).chain.segment.id, 'SEG2');
  const brandSegments = await h.get<Array<{id: string; backPlant: string}>>('/desk/segments', 'brand');
  assert.deepEqual(brandSegments.map(s => [s.id, s.backPlant]).sort(),
    [['SEG1', 'pack-mill'], ['SEG2', 'pack-mill-2']]);

  // 服务重开后分段凭据与追溯一致；同一 request 编号重放原确认返回原回执。
  await h.reboot();
  const afterReboot = await h.get<{chain: {uses: Array<{evidence: {inspection: string}}>}}>(
    '/desk/chain-lot/B2', 'brand');
  assert.equal(afterReboot.chain.uses[0]?.evidence.inspection, 'WI1');
  const replay = await h.post('back2Store', 'confirm-handover', h2ReceiptBody, 'confirm-H2-key');
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, h2Confirmed);
});

test('前段证据修订分诊：不合格须前厂处理，重新验收后后批方可放行', async t => {
  const h = await bench();
  t.after(h.dispose);
  const ctx = await chainToReceipt(h, {});

  // 后厂已完成检验与包装（尚未发货），成品批 B1 处于 open。
  h.advance();
  const b1 = await h.command<Lot>('back', 'open-lot',
    segmentedLotBody(h, ctx.bc, ctx.art, ctx.segment, [{handover: 'H1', wip: 'W1', qty: 40}], 'B1', 40));
  h.advance();
  const b1Insp = await h.command<Inspection>('backLab', 'record-inspection', labBodyLike(h, b1, 1, 'back-lab-B1'));
  const b1Pack = await h.command<PackagingProof>('back', 'check-packaging', packingLike(h, b1, 2, 'proof-B1'));

  // 前段证据被修订：新报告不合格（wip-mass 600 超出上限 500）。
  h.advance();
  const wi2 = await h.command<WipInspection>('frontLab', 'record-wip-inspection',
    wipLabBody(h, ctx.wip, await wipRev(h, 'W1', 'front'), 'WI2', 600, 6));
  assert.ok(wi2.findings.length > 0);
  let board = await h.get<{lots: Array<{id: string; status: {releaseable: boolean;
    blockers: Array<{code: string; org: string; stage: string}>}}>;
    frontActions: Array<{code: string; org: string; wip: string}>}>(
    '/desk/segment/SEG1', 'brand');
  const b1Board = board.lots.find(lot => lot.id === 'B1')!;
  assert.equal(b1Board.status.releaseable, false);
  assert.ok(b1Board.status.blockers.some(b => b.code === 'wip_evidence_failed' && b.org === 'front-mill'));
  assert.ok(board.frontActions.some(a => a.code === 'wip_evidence_failed' && a.wip === 'W1'));
  await h.rejected('brand', 'release-lot', releaseLike(b1, 3, b1Insp, b1Pack),
    409, 'wip_evidence_failed');

  // 前厂返工后给出合格修订报告，但尚未重新验收：分诊为“证据已修订待前厂验收”。
  h.advance();
  const wi3 = await h.command<WipInspection>('frontLab', 'record-wip-inspection',
    wipLabBody(h, ctx.wip, await wipRev(h, 'W1', 'front'), 'WI3', 150, 6));
  board = await h.get('/desk/segment/SEG1', 'brand');
  const b1Board2 = board.lots.find(lot => lot.id === 'B1')!;
  assert.ok(b1Board2.status.blockers.some(b => b.code === 'wip_evidence_revised' && b.org === 'front-mill'));
  await h.rejected('brand', 'release-lot', releaseLike(b1, 3, b1Insp, b1Pack),
    409, 'wip_evidence_revised');

  // 前厂按最新合格报告重新验收后，B1 可完成放行；分装时快照仍指向 WI1。
  const wRev = await wipRev(h, 'W1', 'front');
  await h.command<WipBatch>('front', 'accept-wip', acceptWipBody(ctx.wip, wRev, wi3));
  board = await h.get('/desk/segment/SEG1', 'brand');
  const b1Board3 = board.lots.find(lot => lot.id === 'B1')!;
  assert.equal(b1Board3.status.releaseable, true);
  assert.deepEqual(b1Board3.status.blockers, []);
  const released = await h.command<Lot>('brand', 'release-lot', releaseLike(b1, 3, b1Insp, b1Pack));
  assert.equal(released.disposition, 'released');
  const box = await h.get<{chain: {uses: Array<{snapshotInspection: {id: string};
    latestInspection: {id: string}; revisedAfterUse: boolean; revisionState: string}>}}>(
    '/desk/chain-lot/B1', 'brand');
  assert.equal(box.chain.uses[0]?.snapshotInspection.id, 'WI1');
  assert.equal(box.chain.uses[0]?.latestInspection.id, 'WI3');
  assert.equal(box.chain.uses[0]?.revisedAfterUse, true);
  assert.equal(box.chain.uses[0]?.revisionState, 'ok');
  void wi3;
});

test('分段关系与接口访问边界：跨品牌不可见，岗位越权被拒，凭据重放一致', async t => {
  const h = await bench();
  t.after(h.dispose);
  const ctx = await chainHappyPath(h);

  assert.equal((await h.call('/desk/segments')).status, 401);
  assert.equal((await h.call('/desk/segment/SEG1', 'outside')).status, 404);
  assert.equal((await h.call('/desk/wip/W1', 'outside')).status, 404);
  assert.equal((await h.call('/desk/handover/H1', 'outside')).status, 404);
  await h.rejected('otherPlant', 'create-segment', {segment: 'SX',
    frontAgreement: 'F1', frontVersion: ctx.frontContract.id,
    backAgreement: 'B1', backVersion: ctx.backContract.id}, 403, 'forbidden');
  // 同一品牌不能把同一份委托同时当作两段。
  await h.rejected('brand', 'create-segment', {segment: 'SDUP',
    frontAgreement: 'B1', frontVersion: ctx.backContract.id,
    backAgreement: 'B1', backVersion: ctx.backContract.id}, 422, 'segment_split');
  // 后厂质量岗可读前厂检验证据，但不能改写。
  const wipAsBackLab = await h.get<{inspections: Array<{id: string; findings: unknown[]}>}>('/desk/wip/W1', 'backLab');
  assert.ok(wipAsBackLab.inspections.some(i => i.id === 'WI1' && i.findings.length === 0));
  await h.rejected('backLab', 'record-wip-inspection',
    wipLabBody(h, ctx.wip, ctx.wip.revision, 'WI-X'), 404, 'not_found');
  // 前厂质量岗不能替后厂登记成品检验。
  await h.rejected('frontLab', 'record-inspection',
    {lot: ctx.lot.id, version: ctx.lot.revision, inspection: 'x', report: 'y',
      collectedAt: h.at(), readings: []}, 404, 'not_found');
  // 幂等：同一 request 编号重放创建分段返回同一实体。
  const key = 'segment-idem-key';
  const body = {segment: 'SEGIDEM', frontAgreement: 'F1', frontVersion: ctx.frontContract.id,
    backAgreement: 'B1', backVersion: ctx.backContract.id};
  const first = await h.post('brand', 'create-segment', body, key);
  assert.equal(first.status, 200);
  const second = await h.post('brand', 'create-segment', body, key);
  assert.deepEqual(second.body, first.body);
  // 路由别名与短路径可用。
  assert.equal((await h.call('/desk/chain/SEG1', 'brand')).status, 200);
  const aliasBody = {segment: 'SEGALIAS', frontAgreement: 'F1', frontVersion: ctx.frontContract.id,
    backAgreement: 'B1', backVersion: ctx.backContract.id};
  const alias = await h.post('brand', 'segment', aliasBody, 'alias-segment-key');
  assert.equal(alias.status, 200);
  assert.equal((alias.body as Segment).id, 'SEGALIAS');
  assert.equal((await h.call('/desk/chain-trace/B1', 'front')).status, 200);
});

test('两段许可各自负责：前厂许可取消后停止新在制品与交付，旧凭据仍可回查', async t => {
  const h = await bench();
  t.after(h.dispose);
  const ctx = await chainToReceipt(h, {});

  // 登记台取消前厂品类许可，生效时间取当前办理时刻。
  await h.command('register', 'revoke-permit', {
    permit: 'permit-front', version: 1, effectiveAt: h.at(), reason: '前厂该品类许可暂停',
  });
  await h.rejected('front', 'open-wip', wipBody(h, ctx.segment, 'W4', 10), 409, 'permit_scope');
  await h.rejected('frontStore', 'create-handover',
    handoverBody(h, ctx.segment, [{wip: 'W1', qty: 1}]), 409, 'permit_scope');
  // 链条只读证据不受影响。
  await h.get('/desk/segment/SEG1', 'brand');
  const wipView = await h.get<{wip: WipBatch; inspections: Array<{id: string}>}>(
    '/desk/wip/W1', 'brand');
  assert.equal(wipView.wip.acceptance?.inspection, 'WI1');
  assert.ok(wipView.inspections.some(i => i.id === 'WI1'));
  const handover = await h.get<Handover>('/desk/handover/H1', 'backStore');
  assert.equal(handover.state, 'confirmed');
});
