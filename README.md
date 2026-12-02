# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |
| 附件登记与检查 | `registerAttachment`、`inspectAttachment` | 附件有独立编号：登记提供 `id`、`serial`、`fitsKinds`（可装的主器具类别）、可选 `label`；检查提供 `attachmentId`、`attachmentVersion`、`passed`、`note`。 |
| 组合试用预约 | `reserveCombination` | `combinationId`、`caseId`、`caseVersion`、`attachmentId`、`attachmentVersion`、`segments`（两段各含 `index`、`assetId`、`assetVersion`、`slotId`、`slotVersion`）。两段必须是不同主件和不同时段，第二段开始不早于第一段结束；两件主件都须满足最近一次评估，附件须能装两件主件，且其两段时段跨度不得与其他有效组合重叠。 |
| 组合试配与交接 | `fitCombination`、`handoverCombination` | 均带 `combinationId`、`combinationVersion`、`segment`（1 或 2）。试配带 `satisfactory`、`evidence`。交接带 `receipt`、`dueAt` 和实际发出的 `items: [{itemType: 'main'\|'attachment', itemId, serial}]`；第二段若附件已在家庭手中，只登记第二件主件，并可用 `attachmentId`、`attachmentSerial` 核对同一件附件。 |
| 组合归还与清点 | `acceptCombinationReturn`、`clearCombinationReturn` | 归还带 `itemType`（`main`/`attachment`）、`serial`、`receipt`、`condition`；主件另带 `segment`，附件另带 `attachmentId`。清点带 `passed`、`note`，同样按 `itemType` 定位行。 |
| 附件替换与第二段取消 | `replaceCombinationAttachment`、`cancelSecondSegment`、`cancelCombination` | 损坏附件提前退回后，用 `replaceCombinationAttachment`（`attachmentId`、`attachmentVersion`、可选 `reason`）确认新的兼容附件；此前第二段交接被 `attachment_replacement_required` 阻止。`cancelSecondSegment` 立即解锁未发出的第二主件和未使用时段；`cancelCombination` 取消整组中仍在预约状态的段落。 |

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 查询与检查

`/desk` 按角色给出待办（含组合试用待办 `combinations`），`/cases/<id>` 查看申请（含当前组合 `combination` 摘要），`/cases/<id>/plans` 查看单件适配候选，`/cases/<id>/combination-plan`（或 `/combinations/plan?caseId=`）按最近一次评估返回“两件主件 + 两段时段 + 一件共用附件”的可用组合，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量，`/attachments` 查看附件台账，`/combinations` 与 `/combinations/<id>` 查看组合单、两段状态和逐行保管记录，`/calendar?from=…&until=…` 查看时段，`/exceptions` 查看逾期、待检查记录（含 `attachmentTasks` 与 `blockedCombinations`）。`/custody` 按回单追踪交接和归还（含 `combinationItems` 多件行），`/custody/receipts/<id>` 按编号查询；组合交接回单返回 `lines`（当时交接的全部实物编号）与 `outstanding`（仍未归还的实物），组合归还回单返回其对应的交接回单。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。报表区间左闭右开，当前待办按当前已提交数据计算。

## 组合试用（两件主器具与一件共用附件）

有些家庭需要在不同日期分别试两件主器具，两件都必须满足最近一次评估记录的尺寸、承载与特征要求；站点另配一件能装在两件主件上的附件，附件有独立编号（独立台账 `/attachments` 与独立回单行）。该流程是与单件借用并行的正式流程，`reserve`/`fit`/`handover` 等单件命令的行为保持不变。

1. **查组合**：`GET /cases/<caseId>/combination-plan` 只使用该申请最近一次评估（`assessment.revision`），列出满足参数的两件不同主件、两个先后不重叠且不晚于目标日期的时段，以及已检查可用、适配两类主件且时段跨度不与其他有效组合重叠的附件；每个候选都带回全部记录版本。
2. **一次预约锁整组**：`reserveCombination` 在同一笔日志提交中锁定两件主件（`held`）、两个时段（`held`）并建立组合单；家庭申请记录到组合的链接。附件按“两段时段跨度”做重叠判定：同一件附件不得排给时间重叠的两户（`attachment_overlap`），日期不重叠的两户可以先后共用。版本冲突返回 `stale_version`，任一资源不满足条件则整笔不生效。
3. **第一段**：在第一段时段窗口内由该时段专家 `fitCombination` 登记试配；通过后 `handoverCombination` 的 `items` 按实物编号登记实际发出的第一件主件和附件，一张交接回单可含多行。回单编号全站唯一，同一 `requestId` 重试返回原回执，换新编号复用回单号返回 `receipt_exists`。
4. **第一段归还**：`acceptCombinationReturn` 按 `itemType`/`segment`/`attachmentId` 和 `serial` 逐行登记归还（主件进入待检），`clearCombinationReturn` 由库管清点；第一件主件检查合格后释放回库存。附件留在家庭手中，其回单行仍显示未归还。
5. **第二段交接**：第二段 `fitCombination` 通过后，`handoverCombination` 核对组合当前附件在第一段回单下存在未归还行——此时只登记第二件主件；可传 `attachmentId`/`attachmentSerial` 与家中实物核对，传错返回 `attachment_mismatch`，试图再发一件同附件返回 `attachment_already_on_loan`。若当前附件没有未归还行（例如已按损坏提前退回并确认了替换件），则第二段交接必须把新附件列入 `items` 一并发出。
6. **损坏提前退回**：附件损坏可随时经 `acceptCombinationReturn`（`condition: 'damaged'`）和 `clearCombinationReturn` 退回；原第二段预约（第二主件与时段）继续保留，组合进入 `blocked-attachment`。在 `replaceCombinationAttachment` 确认一件已检查、兼容两件主件且无时段重叠的新附件之前，第二段交接返回 `attachment_replacement_required`，不能按旧预约发出。
7. **第一段后取消第二段**：`cancelSecondSegment` 立即把未发出的第二主件恢复 `available`、未使用时段恢复 `available`（已过开始时间则置 `cancelled`）。留在家里的附件仍挂在有效交接回单下；在它实际归还并经 `clearCombinationReturn` 完成检查之前，该家庭的新预约被 `attachment_outstanding`/`combination_active` 阻止。附件清点完成后组合置 `cancelled`、申请回到 `assessed`，可重新办理单件或组合预约。
8. **正常收尾**：第二段主件与附件归还、逐行清点合格后，组合置 `completed`，家庭申请置 `closed`（`combination-completed`）；每次回单都可经 `/custody/receipts/<id>` 查到当时交接编号与剩余未归还实物，重试同一回单不会重复发出或归还。

组合命令同时提供短别名（如 `bookCombination`、`fitCombinationSegment`、`handoverCombinationSegment`、`returnCombination`、`clearCombination`、`replaceAttachment`、`cancelSecondTrial`、`registerAccessory`、`inspectAccessory`），行为与正式名称一致。

执行 `npm test` 检查业务边界及冲突处理（含组合试用的重叠排期、多行回单、替换附件与取消解锁）。完成构建后，`npm run accept` 使用临时站点数据依次走一遍单件 HTTP 流程（预约、停用、退回以及关停重开后的回执）和组合试用 HTTP 流程（两段预约、多件交接回单、同件附件核对与两段收尾）。
