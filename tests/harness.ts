import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import {lotServer} from '../src/server.js';
import {Store} from '../src/core/store.js';
import type {Agreement, AgreementVersion, Terms} from '../src/commission/agreement.js';
import type {Artwork} from '../src/commission/artwork.js';
import type {Lot, PackagingProof} from '../src/plant/lots.js';
import type {Inspection} from '../src/plant/clearance.js';
import type {Dispatch} from '../src/market/dispatch.js';
import type {Segment} from '../src/chain/segment.js';
import type {WipBatch, WipInspection} from '../src/chain/wip.js';
import type {Handover} from '../src/chain/handover.js';

const directory = {
  register: {org:'regional',role:'registry'},
  brand: {org:'orchard',role:'brand'},
  plant: {org:'mill',role:'plant'},
  lab: {org:'mill',role:'lab'},
  warehouse: {org:'mill',role:'warehouse'},
  recipient: {org:'market',role:'warehouse'},
  north: {org:'north-county',role:'regulator'},
  south: {org:'south-county',role:'regulator'},
  outside: {org:'other-brand',role:'brand'},
  otherPlant: {org:'other-plant',role:'plant'},
  front: {org:'front-mill',role:'plant'},
  frontLab: {org:'front-mill',role:'lab'},
  frontStore: {org:'front-mill',role:'warehouse'},
  back: {org:'pack-mill',role:'plant'},
  backLab: {org:'pack-mill',role:'lab'},
  backStore: {org:'pack-mill',role:'warehouse'},
  back2: {org:'pack-mill-2',role:'plant'},
  back2Lab: {org:'pack-mill-2',role:'lab'},
  back2Store: {org:'pack-mill-2',role:'warehouse'},
};
type Staff = keyof typeof directory;

export const brandAddress = '北县示范路 31 号';
export const plantAddress = '南县示范路 8 号';
export const demoContact = '北县委托方服务台';

export const terms: Terms = {
  product:'演示谷物脆片',category:'cereal',brandPermit:'permit-brand',plantPermit:'permit-plant',
  validFrom:'2026-01-01T00:00:00.000Z',validUntil:'2027-01-01T00:00:00.000Z',maxUnits:300,
  metrics:[{name:'net-mass',unit:'g',minimum:150,maximum:160},
    {name:'seal-check',unit:'score',minimum:9,maximum:10}],
};

export async function bench() {
  const folder = await mkdtemp(join(tmpdir(), 'commissioned-desk-'));
  const path = join(folder, 'desk.sqlite');
  const accounts = Object.entries(directory).map(([id, entry]) => ({
    ...entry,id,secret:randomBytes(32).toString('base64url'),
  }));
  let now = '2026-02-13T16:00:00.000Z';
  let tick = 0;
  let origin = '';
  let store:Store;
  let server:ReturnType<typeof lotServer>;
  const open = async () => {
    store = new Store(path);
    server = lotServer(store, accounts, () => now);
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    origin = 'http://127.0.0.1:' + address.port;
  };
  const close = async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
  };
  await open();
  const call = async (path:string, actor?:Staff, body?:unknown, type='application/json') => {
    const headers:Record<string,string> = {};
    if(actor) {
      const account = accounts.find(row => row.id === actor);
      assert.ok(account);
      headers.Authorization = 'Bearer ' + account.secret;
    }
    if(body!==undefined) {
      headers['Content-Type'] = type;
    }
    const result=await fetch(origin+path, {
      method:body===undefined?'GET':'POST',headers,
      body:body===undefined?undefined:typeof body==='string'?body:JSON.stringify(body),
    });
    return {status:result.status,body:await result.json() as unknown,headers:result.headers};
  };
  const post = (actor:Staff,name:string,body:Record<string,unknown>,key?:string) =>
    call('/commands/'+name,actor,{request:key??'r'+(++tick),...body});
  return {
    call,post,
    async command<T>(actor:Staff,name:string,body:Record<string,unknown>,key?:string):Promise<T> {
      const result=await post(actor,name,body,key);
      assert.equal(result.status,200, name+ ' '+JSON.stringify(result.body));
      return result.body as T;
    },
    async rejected(actor:Staff,name:string,body:Record<string,unknown>,status:number,code:string,key?:string) {
      const result=await post(actor,name,body,key);
      assert.equal(result.status,status,JSON.stringify(result.body));
      assert.equal((result.body as {error:string}).error,code);
    },
    async get<T>(path:string,actor?:Staff):Promise<T> {
      const result=await call(path,actor);
      assert.equal(result.status,200,JSON.stringify(result.body));
      return result.body as T;
    },
    at:()=>now,
    advance(minutes=1) {
      now=new Date(Date.parse(now)+minutes*60_000).toISOString();
      return now;
    },
    async reboot() { await close(); await open(); },
    async dispose() { await close(); await rm(folder,{recursive:true,force:true}); },
  };
}
export type Bench = Awaited<ReturnType<typeof bench>>;

export async function register(h:Bench) {
  for(const item of [
    {party:'orchard',type:'brand',name:'示范谷物商行',address:brandAddress,contact:demoContact,county:'north-county'},
    {party:'mill',type:'plant',name:'示范谷物工厂',address:plantAddress,contact:'南县工厂服务台',county:'south-county'},
    {party:'other-plant',type:'plant',name:'另一示范工厂',address:'南县试验路 3 号',contact:'其他服务台',county:'south-county'},
  ]) {
    await h.command('register','register-party',item);
  }
  for(const [party,permit] of [['orchard','permit-brand'],['mill','permit-plant']]) {
    await h.command('register','grant-permit',{party,permit,categories:['cereal'],
      validFrom:terms.validFrom,validUntil:terms.validUntil});
  }
}

export const proposal = (newTerms:Terms=terms) => ({agreement:'A1',plant:'mill',terms:newTerms});
export const signInput = (row:Agreement) => ({
  agreement:row.id,version:row.revision,fingerprint:row.fingerprint,
});
export const labelBody = (contract:string, artwork='mark-1', address=brandAddress) => ({
  agreementVersion:contract,artwork,
  brand:{heading:'委托方',name:'示范谷物商行',address},
  plant:{heading:'受托单位',name:'示范谷物工厂',address:plantAddress},
  customerContact:demoContact,
});

export async function label(h:Bench,contract:string,artwork='mark-1',address=brandAddress) {
  const draft=await h.command<Artwork>('brand','create-artwork',labelBody(contract,artwork,address));
  const signed=await h.command<Artwork>('plant','approve-artwork',{
    artwork,version:draft.revision,fingerprint:draft.fingerprint,
  });
  return h.command<Artwork>('brand','approve-artwork',{
    artwork,version:signed.revision,fingerprint:draft.fingerprint,
  });
}

export async function signedAgreement(h:Bench) {
  await register(h);
  const proposed=await h.command<Agreement>('brand','propose-agreement',proposal());
  return h.command<AgreementVersion>('plant','sign-agreement',signInput(proposed));
}

export interface Seed {
  contract: AgreementVersion;
  artwork: Artwork;
}

export async function ready(h:Bench):Promise<Seed> {
  const contract=await signedAgreement(h);
  const artwork=await label(h,contract.id);
  return {contract,artwork};
}

export const lotBody = (h:Bench,seed:Seed,lot='L1',produced=60,supplierLot='S1') => ({
  lot,agreement:seed.contract.agreementId,agreementVersion:seed.contract.id,
  artwork:seed.artwork.id,produced,producedAt:h.at(),
  sources:[{supplier:'grower',supplierLot,material:'grain',quantityGrams:120_000}],
});

export const labBody = (h:Bench,lot:Lot,version:number,key='lab1',weight=155) => ({
  lot:lot.id,version,inspection:key,report:'document-'+key,collectedAt:h.at(),
  readings:[{name:'net-mass',unit:'g',value:weight},{name:'seal-check',unit:'score',value:10}],
});

export const packingBody = (h:Bench,lot:Lot,version:number,key='proof1') => ({
  lot:lot.id,version,proof:key,printRun:'print-'+key,artworkFingerprint:lot.artworkFingerprint,
  printed:lot.produced+10,applied:lot.produced,destroyed:4,retained:6,
  witnessedAt:h.at(),statement:'实贴数量及剩余标签经清点',
});

export function releaseBody(lot:Lot,version:number,inspection:Inspection,packing:PackagingProof) {
  return {lot:lot.id,version,inspection:inspection.id,
    inspectionFingerprint:inspection.fingerprint,packagingProof:packing.id};
}

export async function release(h:Bench,seed:Seed,lot='L1',supply='S1') {
  const opened=await h.command<Lot>('plant','open-lot',lotBody(h,seed,lot,60,supply));
  h.advance();
  const first=await h.command<Inspection>('lab','record-inspection',labBody(h,opened,1,'lab-'+lot));
  const packed=await h.command<PackagingProof>('plant','check-packaging',packingBody(h,opened,2,'proof-'+lot));
  return h.command<Lot>('brand','release-lot',releaseBody(opened,3,first,packed));
}

export async function receiver(h:Bench) {
  await h.command('brand','add-receiver',{
    receiver:'R1',destination:'market',code:'branch-01',channel:'shop',
    address:'门店收货入口',contact:'门店收货组',
  });
}

export const loadBody = (lot:Lot,qty:number,key='D1') => ({
  dispatch:key,docket:'docket-'+key,receiver:'R1',lines:[{lot:lot.id,qty,version:lot.revision}],
});

export const receiptBody = (h:Bench, dispatch:Dispatch, lot:Lot, received:number, refused:number) => ({
  dispatch:dispatch.id,version:dispatch.revision,signedAt:h.at(),code:'receipt-'+dispatch.id,
  lines:[{lot:lot.id,received,refused}],
});

export interface LotTrace {
  lot:Lot;
  inventory:{shippable:number;allocated:number;held:number;returnedInIsolation:number};
  release:{lastResult:string;inspections:Inspection[];packaging:PackagingProof[]};
  releaseBlock:{code:string}|null;
}

export const lotTrace=(h:Bench,key='L1')=>h.get<LotTrace>('/desk/lot/'+key,'brand');

// ── 分段委托与工厂间交付（第 009 题）────────────────────────────────────────

export const frontAddress = '西县加工路 12 号';
export const backAddress = '北县分装路 22 号';
export const back2Address = '北县包装街 9 号';

export const frontTerms: Terms = {
  product: '谷物脆片在制品', category: 'semi-cereal',
  brandPermit: 'permit-chain-brand', plantPermit: 'permit-front',
  validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z',
  maxUnits: 2000,
  metrics: [
    {name: 'wip-mass', unit: 'kg', minimum: 10, maximum: 500},
    {name: 'wip-moisture', unit: 'percent', minimum: 2, maximum: 12},
  ],
};

export const backTerms: Terms = {
  product: '演示谷物脆片', category: 'packed-cereal',
  brandPermit: 'permit-chain-brand', plantPermit: 'permit-back',
  validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z',
  maxUnits: 500,
  metrics: [
    {name: 'net-mass', unit: 'g', minimum: 150, maximum: 160},
    {name: 'seal-check', unit: 'score', minimum: 9, maximum: 10},
  ],
};

export const back2Terms: Terms = {
  ...backTerms, plantPermit: 'permit-back2',
};

/** 登记分段链条上的前厂、后厂（及可选的第二后厂）与各自品类许可。 */
export async function registerChain(h: Bench, secondBack = false) {
  await h.command('register', 'register-party', {
    party: 'front-mill', type: 'plant', name: '西厂前段加工厂', address: frontAddress,
    contact: '前段加工服务台', county: 'south-county',
  });
  await h.command('register', 'register-party', {
    party: 'pack-mill', type: 'plant', name: '北厂成品分装厂', address: backAddress,
    contact: '分装服务台', county: 'north-county',
  });
  await h.command('register', 'grant-permit', {
    party: 'orchard', permit: 'permit-chain-brand', categories: ['semi-cereal', 'packed-cereal'],
    validFrom: terms.validFrom, validUntil: terms.validUntil,
  });
  await h.command('register', 'grant-permit', {
    party: 'front-mill', permit: 'permit-front', categories: ['semi-cereal'],
    validFrom: terms.validFrom, validUntil: terms.validUntil,
  });
  await h.command('register', 'grant-permit', {
    party: 'pack-mill', permit: 'permit-back', categories: ['packed-cereal'],
    validFrom: terms.validFrom, validUntil: terms.validUntil,
  });
  if (secondBack) {
    await h.command('register', 'register-party', {
      party: 'pack-mill-2', type: 'plant', name: '东城替换分装厂', address: back2Address,
      contact: '第二分装服务台', county: 'east-county',
    });
    await h.command('register', 'grant-permit', {
      party: 'pack-mill-2', permit: 'permit-back2', categories: ['packed-cereal'],
      validFrom: terms.validFrom, validUntil: terms.validUntil,
    });
  }
}

/** 品牌提案、指定工厂岗位签署一份委托并返回签署版本。 */
export async function signAgreementFor(
  h: Bench, agreement: string, plant: string, signer: Staff, newTerms: Terms,
): Promise<AgreementVersion> {
  const proposed = await h.command<Agreement>('brand', 'propose-agreement',
    {agreement, plant, terms: newTerms});
  return h.command<AgreementVersion>(signer, 'sign-agreement', signInput(proposed));
}

/** 为任意后段委托制作并双方确认标签，标签主体名称/地址必须与登记工厂一致。 */
export async function labelFor(
  h: Bench, contract: AgreementVersion, artwork: string,
  plantName: string, plantAddress: string, plantSigner: Staff,
): Promise<Artwork> {
  const body = {
    agreementVersion: contract.id, artwork,
    brand: {heading: '委托方', name: '示范谷物商行', address: brandAddress},
    plant: {heading: '受托单位', name: plantName, address: plantAddress},
    customerContact: demoContact,
  };
  const draft = await h.command<Artwork>('brand', 'create-artwork', body);
  const plantSigned = await h.command<Artwork>(plantSigner, 'approve-artwork', {
    artwork, version: draft.revision, fingerprint: draft.fingerprint,
  });
  return h.command<Artwork>('brand', 'approve-artwork', {
    artwork, version: plantSigned.revision, fingerprint: draft.fingerprint,
  });
}

export async function createChainSegment(
  h: Bench, frontContract: AgreementVersion, backContract: AgreementVersion,
  segment = 'SEG1', frontAgreement = 'F1', backAgreement = 'B1',
): Promise<Segment> {
  return h.command<Segment>('brand', 'create-segment', {
    segment, frontAgreement, frontVersion: frontContract.id,
    backAgreement, backVersion: backContract.id,
  });
}

export const wipBody = (h: Bench, segment: Segment, wip = 'W1', quantity = 100,
  producedAt = h.at(), unit = 'kg') => ({
  wip, segment: segment.id, producedAt, quantity, unit,
  sources: [{supplier: 'grower', supplierLot: 'RAW-1', material: 'grain', quantityGrams: 500_000}],
});

export const wipLabBody = (h: Bench, wip: WipBatch, version: number, key = 'WI1',
  mass = 150, moisture = 6) => ({
  wip: wip.id, version, inspection: key, report: 'wip-report-' + key, collectedAt: h.at(),
  readings: [
    {name: 'wip-mass', unit: 'kg', value: mass},
    {name: 'wip-moisture', unit: 'percent', value: moisture},
  ],
});

export const acceptWipBody = (wip: WipBatch, version: number, inspection: WipInspection) => ({
  wip: wip.id, version, inspection: inspection.id, inspectionFingerprint: inspection.fingerprint,
});

export const handoverBody = (h: Bench, segment: Segment,
  lines: Array<{wip: string; qty: number; version?: number}>, key = 'H1', docket = 'docket-H1') => ({
  handover: key, segment: segment.id, docket, lines,
});

export const confirmHandoverBody = (h: Bench, handover: Handover,
  lines: Array<{wip: string; accepted: number; refused: number; reason?: string}>,
  code = 'receipt-H1', confirmedAt = h.at()) => ({
  handover: handover.id, version: handover.revision, code, confirmedAt, lines,
});

export const segmentedLotBody = (h: Bench, contract: AgreementVersion, artwork: Artwork,
  segment: Segment, uses: Array<{handover: string; wip: string; qty: number}>,
  lot = 'B1', produced = 40, producedAt = h.at()) => ({
  lot, agreement: contract.agreementId, agreementVersion: contract.id, artwork: artwork.id,
  produced, producedAt, segment: segment.id, wipUses: uses,
});

/** 走通一条分段主链路：两段委托+标签+关系、WIP 验收、交接部分签收、后厂检验包装放行。 */
export async function chainHappyPath(h: Bench) {
  await register(h);
  await registerChain(h);
  const frontContract = await signAgreementFor(h, 'F1', 'front-mill', 'front', frontTerms);
  const backContract = await signAgreementFor(h, 'B1', 'pack-mill', 'back', backTerms);
  const backArtwork = await labelFor(h, backContract, 'mark-back', '北厂成品分装厂', backAddress, 'back');
  const segment = await createChainSegment(h, frontContract, backContract);

  h.advance();
  const wip = await h.command<WipBatch>('front', 'open-wip', wipBody(h, segment, 'W1', 100));
  h.advance();
  const wipInspection = await h.command<WipInspection>('frontLab', 'record-wip-inspection',
    wipLabBody(h, wip, 1, 'WI1'));
  const acceptedWip = await h.command<WipBatch>('front', 'accept-wip',
    acceptWipBody(wip, 2, wipInspection));

  const handover = await h.command<Handover>('frontStore', 'create-handover',
    handoverBody(h, segment, [{wip: 'W1', qty: 60, version: acceptedWip.revision}], 'H1'));
  h.advance();
  const confirmed = await h.command<Handover>('backStore', 'confirm-handover',
    confirmHandoverBody(h, handover, [
      {wip: 'W1', accepted: 50, refused: 10, reason: '车厢受潮，外层 10kg 结块不符可用状态'},
    ]));

  h.advance();
  const lot = await h.command<Lot>('back', 'open-lot',
    segmentedLotBody(h, backContract, backArtwork, segment, [{handover: 'H1', wip: 'W1', qty: 40}], 'B1', 40));
  h.advance();
  const inspection = await h.command<Inspection>('backLab', 'record-inspection',
    labBody(h, lot, 1, 'back-lab-B1', 155));
  const packing = await h.command<PackagingProof>('back', 'check-packaging',
    packingBody(h, lot, 2, 'proof-B1'));
  const released = await h.command<Lot>('brand', 'release-lot',
    releaseBody(lot, 3, inspection, packing));
  return {segment, frontContract, backContract, backArtwork, wip: acceptedWip,
    wipInspection, handover, confirmed, lot, inspection, packing, released};
}
