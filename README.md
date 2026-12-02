# 委托食品批次台账

品牌方、代工厂和门店可以分别记录办理事实，按产品批次查到当时的委托版本、标签与出货去向。数据保存在本地 SQLite 库。本服务使用约定的办理规则、人工查验资料与合成样本，可用于联调业务流程。除“一份委托一个厂”的普通链路外，还支持**分段委托与工厂间交付**：同一品牌可把前段加工交给前厂、成品分装交给后厂，用分段关系、带批号在制品、工厂间交接回执和投料耗用链接证明后厂使用的是前厂已验收的在制品；同一品牌的普通单厂批次仍按原流程办理。

## 启动

使用 Node.js 22.13 或更高版本。首次准备开发环境时按锁文件安装工具依赖。已准备的环境可直接运行：

```sh
npm run build
npm start
```

服务绑定 `127.0.0.1`，端口由 `PORT` 指定，默认 8080。数据库路径由 `COMMISSIONED_DB` 指定，默认 `var/lots.sqlite`。应将数据库及其旁文件放在服务账户私有的目录中。

通过 `COMMISSIONED_STAFF_FILE` 提供本地 JSON 数组，每条记录包含唯一的 `id`、机构编号 `org`、`role` 和至少 24 个字符的随机 `secret`，凭据由部署方生成并保管。岗位有 `registry`（登记台）、`brand`（委托方）、`plant`（生产方）、`lab`（厂内质量组）、`warehouse`（厂内库房或门店）、`regulator`（属地收件台）。属地账号的机构编号是县编号，其他岗位使用其企业或门店编号。分段链条中的前厂与后厂是不同企业，应分别使用各自企业编号下的 `plant`、`lab`、`warehouse` 账号；品牌账号的机构编号为委托方企业编号。未提供人员文件时，只开放健康检查和已有放行批次的公开追溯。

## 办理方式

所有写入走 `POST /commands/<名称>`，正文为 JSON，每条请求须带本岗位生成的 `request` 编号。重发同内容返回原回执。带 `version` 的写入基于读回的当前 `revision`。除工作日日历和报表日期外，时间字段用带毫秒的 UTC ISO 时间。查件接口以 `GET /desk/` 开头。岗位接口都需带 `Authorization: Bearer …`。

| 工作 | 写入命令和关键业务字段 | 回查 |
| --- | --- | --- |
| 登记主体与许可 | `register-party` 用 `party,type,name,address,contact,county`；`grant-permit` 用 `party,permit,categories,validFrom,validUntil`；`revoke-permit` 登记取消生效时间 `effectiveAt`；`update-contact` 变更主体地址与联系方式。 | `party/<编号>`、`compliance` |
| 委托和变更 | `propose-agreement` 指定 `agreement,plant,terms`。条款含 `product,category,brandPermit,plantPermit,validFrom,validUntil,maxUnits,metrics`。每个检验项有 `name,unit,minimum,maximum`。受托方用 `sign-agreement` 签署具体版本及 `fingerprint`。`amend-agreement` 提交新条款，`end-agreement` 终止新批次登记。 | `agreement/<编号>`、`capacity/<签署版本>`、`relationship/<签署版本>` |
| 分别申报 | `file-report` 用 `agreementVersion,sentAt,document`，退回重报加当前 `version`；属地用 `decide-report` 登记受理或退回，`set-calendar` 给 `offsetMinutes,working,holidays`。没有配置时使用北京时间和周一至周五。首次送报后保留当次计算的截止日。 | `filings`、`county-history/<委托编号>` |
| 标签核准 | `create-artwork` 指明 `artwork,agreementVersion,brand,plant,customerContact`，两个主体对象填写 `heading,name,address`。双方用 `approve-artwork` 确认同一个指纹，可用 `retire-artwork` 停用。 | `artwork/<编号>` |
| 生产和查验 | `open-lot` 登记 `lot,agreement,agreementVersion,artwork,produced,producedAt,sources`。每个来源有 `supplier,supplierLot,material,quantityGrams`。检验用 `record-inspection`，包含 `inspection,report,collectedAt,readings`，读数采用委托规定的整数单位。实贴清点用 `check-packaging`，含 `proof,printRun,artworkFingerprint,printed,applied,retained,destroyed,witnessedAt,statement`。 | `lot/<编号>`、`sources/<供方>?lot=<来源批次>`、`work` |
| 偏差整改 | 生产方或质量组用 `report-deviation` 登记 `lot,deviation,category,observedAt,observation`。生产方以 `submit-remedy` 交 `performedAt,document,summary`。品牌方在 `review-remedy` 核对材料编号，选择 `accept` 或 `return`。整改后的放行使用相应的新检验和清点。 | `deviation/<编号>`、`deviations` |
| 放行 | 委托方用 `release-lot` 核对 `lot,inspection,inspectionFingerprint,packagingProof`，也可用 `reject-lot` 记录拒绝理由。 | `lot/<编号>`、`lot-history/<编号>?after=…&limit=…` |
| 分拨与收件 | 委托方维护 `add-receiver` 与 `suspend-receiver`；库房用 `dispatch` 指定 `dispatch,docket,receiver,lines`，每行带 `lot,qty,version`。收货方用 `sign-dispatch` 记录 `code,signedAt` 以及每行的 `lot,received,refused`。未签收且无实物处置的发货单可通过 `cancel-dispatch` 撤销。 | `dispatch/<编号>`、`receivers`、`work` |
| 隔离与召回 | 用 `hold-stock` 与 `lift-hold` 管理厂内隔离。委托方用 `raise-recall` 指定 `recall,scope,reason`。范围按 `lot`、`artwork` 或 `source`，用 `ref` 指批号或标签号；以来源召回时另填 `supplier`。厂内以 `confirm-containment` 清点未出货实物，出货件用 `file-recovery` 按发货行、位置和处置凭据记录实物。核对全部数量后用 `close-recall` 结案。 | `recall/<编号>`、`recalls`、`activity?from=…&until=…` |

消费者可用 `GET /trace/lot/<编号>` 查已放行批次当时的标签信息与召回提示。生产、检验、分拨、申报资料通过各岗位的独立入口办理。分拨活动报表按 UTC 日和传入的左闭右开区间统计，拒收与未收到数量分别计入。召回期间无论新旧放行记录，命中的批次均停止分拨。结案保留该批次的召回提示和已确认的处置历史。

## 分段委托与工厂间交付

一段链条由品牌、前段工厂（在制品加工）和后段工厂（成品分装）三个机构组成。两段分别签署委托、分别持有覆盖对应品类的许可并对自己的加工范围、地点和当前许可负责；品牌用分段关系把两份已签版本关联。普通批次不传 `segment`，所有原命令与回查不变。

| 环节 | 写入命令和关键业务字段 | 回查 |
| --- | --- | --- |
| 建立分段关系 | 品牌用 `create-segment`（别名 `segment`）登记 `segment,frontAgreement,frontVersion,backAgreement,backVersion`；两份委托须同属本品牌、工厂类型为 plant 且不是同一厂，引用版本在办理时点有效且双方许可覆盖各自品类。 | `desk/segments`、`desk/segment/<编号>`（含两段资格、交接、在制品账、成品批放行分诊 `lots[].status` 与 `frontActions`）、`desk/chain-work` |
| 前厂在制品 | 前厂生产岗 `open-wip`（别名 `open-wip-lot`）登记 `wip,segment,producedAt,quantity,unit,sources`，数量受前段委托版本 `maxUnits` 约束。前厂质量岗 `record-wip-inspection`（别名 `wip-inspection`）按前段委托的全部指标和单位录读数；前厂 `plant/lab` 用 `accept-wip`（别名 `confirm-wip`）凭最新合格报告的 `inspection,inspectionFingerprint` 验收；修订证据靠更晚取样的新报告和重新验收完成，历史报告全部保留。 | `desk/wips`、`desk/wip/<编号>`（检验、验收、隔离、交接、被哪些成品批耗用、本机构可见事件） |
| 工厂间交付 | 前厂库房 `create-handover`（别名 `handover`）登记 `handover,segment,docket,lines:[{wip,qty,version?}]`，交付量不得超过在制品“产量−已开交付−返工隔离”。后厂库房 `confirm-handover`（别名 `sign-handover`/`receive-handover`）按行确认 `lines:[{wip,accepted,refused,reason?}]` 与 `code,confirmedAt`：`accepted+refused≤sent`，有拒收必须填 `reason`，逐行覆盖全部交付行；`accepted` 才进入后厂可用量。在途单可由前厂库房 `cancel-handover` 撤销。 | `desk/handovers`、`desk/handover/<编号>`（含每行回执、已耗用量与在制品摘要） |
| 后厂分装投料 | 后厂 `open-lot` 在原字段外带 `segment` 与 `wipUses:[{handover,wip,qty}]`。台账校验：交接属于该分段且已确认、接收厂就是本批生产厂；该行 `accepted − 已登记耗用` 足够；在制品与同一前段委托一致且已验收；生产时间不早于在制品产出与交接确认。服务端把当时前段检验的 `inspection,fingerprint,report,collectedAt,acceptanceAt` 快照写入 `wipUses[].evidence`，后厂不能自证前段证据。分段批的 `sources` 可省略，原料血缘改由在制品来源与耗用链承载。 | `desk/lot/<成品批>` 响应新增 `chain`；`desk/chain-lot/<成品批>`（别名 `desk/chain-trace/<编号>`）供品牌及两段工厂按一箱成品回查 |
| 返工与处置 | 前厂或品牌用 `hold-wip` 登记 `wip,version,hold,units,reason` 隔离尚未使用的在制品；可隔离量为 `产量−累计耗用−活跃隔离`，隔离量阻止对应数量继续交付或投用（超限分别报 `handover_quantity`/`wip_reserved`/`wip_hold_exceeds`）。`lift-wip-hold` 解除。已分装批次的耗用行与检验快照不受后续隔离或证据修订影响。 | `desk/wip/<编号>` 的 `holds` 与 `balance` |
| 两阶段放行 | 品牌 `release-lot` 对分段批在原有后段最新合格检验、整改时序、包装清点（标签指纹/实贴数）和委托资格闸门之外，再执行链条闸门：每个耗用行交接与验收有效；在制品当前验收必须对应最新且无不合格结论的前段报告。前段最新报告不合格报 `wip_evidence_failed`（责任厂为前厂，应返工/隔离）；新合格报告尚未重新验收报 `wip_evidence_revised`（前厂 `accept-wip` 后即可放行）。分诊接口在放行前就给出每个 open 成品批的 `releaseable`、阻断项 `code/org/action`。 | `desk/segment/<编号>`、`desk/chain-lot/<编号>` 的 `status` 与 `label` |
| 更换后段厂 | 与新后厂签署新委托、制作并双签新标签（标签主体为新厂名称地址），再建一个新 `segment`（前段委托可复用）。新厂在其首笔 `confirm-handover` 之前 `desk/wips` 为空且不能投料（`handover_not_confirmed`）；确认后本厂 `balance.availableAtBack` 只计发给本厂的签收可用量。旧厂的交接回执、前段验收、耗用快照和已放行成品继续可查；新厂访问旧分段交接或成品回查返回 404。服务重开后凭据与回执重放一致。 | 同上述回查；`desk/segments` 列出品牌全部分段 |

权限与证据边界：所有链条写命令仍走 `POST /commands/<名称>` 并要求岗位 Bearer；`create-segment` 仅品牌，`open-wip`/`accept-wip`/`record-wip-inspection` 限前厂对应岗位（质量检验仅 `lab`），`create-handover`/`cancel-handover` 限前厂库房，`confirm-handover` 限接收后厂库房，`hold-wip` 限前厂生产/库房或品牌。跨机构办理按既有约定返回 404（不泄露存在性）或 403。查询侧按机构过滤：品牌看整条链；前厂看本批在制品、以本厂为发件方的交接以及引用这些在制品的成品耗用；后厂看本厂成品、发给本厂的交接和相关在制品的前段检验证据，但任何一方都不能用本厂确认替代另一厂的现场记录。

## 验证

`npm test` 使用临时数据库，覆盖双方确认、地方工作日、标签变更、整改后复检、分拨互斥、签收差异、召回恢复，以及分段委托主链路、部分拒收与耗用上限、返工隔离与证据快照、更换后段厂与权限边界、前段证据修订分诊、分段许可各自负责和幂等重放（共 19 个用例）。`npm run accept` 在构建后走独立 HTTP 实例，执行委托、检验放行、门店签收、召回和服务重开。测试凭据在进程内临时生成。
