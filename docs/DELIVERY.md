# 交付说明

日期：2026-11-30
交付物：预发命名空间清退演练页（Flask + Docker Compose）
本次迭代：压测开跑前的环境变量核对流程——ConfigMap 键值编辑、带卷作业预览/核对启动、
作业键值快照与清退期间查值。

## 一、实现

### 架构

| 文件 | 作用 |
| --- | --- |
| `app/controlplane.py` | 线程安全的内存控制面：清退状态机、两类资源、ConfigMap 键编辑、环境变量预览/核对、作业快照、列举观测、事件 |
| `app/__init__.py` | Flask 应用、页面路由与 JSON API、错误映射 |
| `app/templates/index.html` + `app/static/*` | 演练页面（含 ConfigMap 编辑面板、带卷作业构建面板），2 秒轮询 `/api/state` |
| `Dockerfile` / `docker-compose.yml` | 容器化启动，暴露 `http://localhost:8080`（本次未改动） |
| `tests/test_drill.py` | 34 项单元 + HTTP 集成测试（原 17 项 + 新增 17 项） |
| `scripts/smoke_drill.py` | 44 项端到端接口演练（对已启动服务） |
| `tests/ui_drill.mjs` | 40 项页面级演练（jsdom 驱动真实页面脚本） |

### 新增能力与关键设计

1. **ConfigMap 键值编辑（演练页可改值、可删键）**
   - `POST /api/configmaps/<name>/keys` 新增/更新单键，`.../keys/delete` 删除单键；
   - 服务端校验：键名非空、最长 253、无首尾空白/换行；值必须为字符串、≤1 MiB；
     单 ConfigMap 最多 64 个键；ConfigMap 不存在返回 404，键不存在的删除返回 404；
   - 每次编辑都推进 `generation` 并写事件日志；删除键的事件会提示哪些作业仍保留快照。

2. **带卷测试作业：先预览、再核对启动**
   - `POST /api/jobs/preview-env` 只读返回所选键的当前值（`values` 键值映射 +
     `previewed_at`）。任一键已删除/不存在 → 409 `ConfigMapKeyMissing`，附
     `missing_keys` 与当前可用键，要求重新核对。
   - `POST /api/jobs/volume` 确认启动，请求体把预览键值原样回传。服务端逐键比对
     当前 ConfigMap：
     - 选中键缺失 → 409 `EnvPreviewStale`（`missing_keys`）；
     - 选中键当前值与预览不同 → 409 `EnvPreviewStale`（`changed_keys` +
       `current_values`）；
     - 任一失败都**不创建作业**，页面提示重新核对；
     - 只改**未选中**的键不参与比对，作业仍按预览值启动；
     - 清退期间（`Terminating`/`Deleted`）准入拒绝，返回 403。
   - 新建作业一律带卷清理终结器 `test.example.com/volume-cleanup`，沿用原有卷清理闸门。

3. **作业键值快照（创建后可见、清退删 ConfigMap 后仍可查）**
   - 创建成功时把实际取值深拷贝到作业记录 `env`，并记录源 `env_configmap`；
   - `/api/state` 的作业视图携带该快照，页面作业卡片以「实际采用的环境变量（创建时
     快照）」分区展示，并明示快照独立于源 ConfigMap；
   - 后续编辑或删除源 ConfigMap 都不会改动快照；清退开始内置 API 先删 ConfigMap，
     尚未删除的作业上仍能查到原值（实测见下）。作业被回收后随记录一起消失，符合
     「从尚未删除的作业上查」的语义。

4. **前端交互取舍**
   - ConfigMap 编辑面板与键选择器按结构签名（ConfigMap 名 + 键集合）决定是否重绘，
     2 秒轮询不会冲掉值班员正在输入的文本；
   - 切换 ConfigMap、勾选变化、预览中键被删都会自动作废旧预览并禁用「确认启动」，
     必须重新预览；
   - 确认被拒后预览框与结果区都给出「重新核对、本次未创建」提示。

5. **沿用的原有设计**：单 worker + 多线程（状态在内存、延迟在锁外）、
   `Active → Terminating → Deleted` 状态机、可信空列表的 generation/drill_id 语义、
   终结器闸门与重置保护，均未改动。

## 二、实测结果

环境限制说明：本机没有 Docker/Podman（无 `docker` 二进制、无守护进程、无 root），
无法实际执行 `docker compose up --build`。依赖（flask 3.1.3、gunicorn 27.0.1）被安装
到工作区之外的隔离目录 `/tmp/drill-pylibs`，并以与容器内**完全一致**的 gunicorn 命令
启动服务实测：

```
PYTHONPATH=/tmp/drill-pylibs DRILL_NAMESPACE=drill-preview \
  /tmp/drill-pylibs/bin/gunicorn --bind 127.0.0.1:5059 \
  --workers 1 --threads 16 --timeout 60 --no-control-socket app:app
```

Compose/Dockerfile 做了结构校验（服务名、端口映射 `8080:5000`、gunicorn 启动命令），
但**未做真实容器构建验证**（见余项 1）。

### 1. 单元 + HTTP 集成测试：34/34 通过

```
PYTHONPATH=/tmp/drill-pylibs python3 -m unittest discover -s tests
Ran 34 tests ... OK
```

新增 17 项覆盖：键的增改删与 400/404 校验、清退期编辑拒绝、预览解析实际值、预览遇
缺失键 409、空/重复键校验、快照创建、选中键改值/删键拒绝创建（且作业确实未产生）、
只改未选键正常启动、preview 与 keys 不一致 400、快照在后续编辑与清退删 ConfigMap 后
保持原值、清退期新建 403，以及全部新接口的 HTTP 层验证。原 17 项测试未修改断言、
全部继续通过。

### 2. 端到端接口演练：44/44 通过

```
python3 -I scripts/smoke_drill.py http://127.0.0.1:5059
全部检查通过。
```

三个规定动作的实测摘录：

- **预览后修改选中键**：
  `选中键值与预览不同：拒绝创建并要求重新核对 — 选中的 ConfigMap 键已删除或取值与
  预览不同，请重新核对后再启动；本次不创建作业`，随后 `本次未创建作业` PASS；
- **选中键删除**：预览返回 `409 ConfigMapKeyMissing — 选中的键已删除或不存在，请
  重新核对后再预览：DRAIN_MODE`；
- **只改未选键**：修改 `FEATURE_PREVIEW`（不在选中列表）后
  `只改未选键：按预览值成功创建带卷作业`，
  `页面状态含作业实际采用的键值快照 — {'DRAIN_MODE': 'graceful', 'LOG_LEVEL': 'warn'}`；
- **清退期间查值**：`开始清退` 后 `ConfigMap 已被清理`，
  `清退删除 ConfigMap 后，作业上仍可查到原键值 — {'LOG_LEVEL': 'warn',
  'DRAIN_MODE': 'graceful'}`；接口离线期间
  `失联期间作业仍保留快照原值可查询` 同样 PASS。

原有清退链路（离线 503、迟到空列表不可信、卷清理、恢复后重新列举、命名空间删除、
准入 403）在新增一个带卷作业的前提下全部复测通过。

### 3. 页面级演练：40/40 通过

```
NODE_PATH=/tmp/drill-node/node_modules node tests/ui_drill.mjs http://127.0.0.1:5059
页面级检查全部通过。
```

用 jsdom 加载真实页面 HTML 并执行真实 `app.js`，覆盖：编辑面板改值/新增/删除键、
勾选键并预览实际取值、改选中键后确认被拒且作业列表无新作业、重新预览后只改未选键
成功启动、作业卡片渲染快照值、源配置再编辑后快照不变、清退后编辑面板提示 ConfigMap
已删而作业卡片仍显示原值、两个带卷作业的卷清理按钮、离线/迟到不可信/恢复重列/删除
全链路。

### 4. 健康检查

gunicorn 启动后 `GET /healthz` 返回
`{"namespace":"drill-preview","status":"ok"}`；容器 HEALTHCHECK 使用同一路径。

## 三、余项

1. **容器构建未实测**：本机无 Docker 运行时，`docker compose up --build` 未实际执行。
   Dockerfile/compose 本次未改动，镜像基于 `python:3.12-slim`，依赖仅
   `flask==3.1.3`、`gunicorn==27.0.1`；建议在有 Docker 的机器上执行
   `docker compose up --build` 后跑
   `python3 scripts/smoke_drill.py http://127.0.0.1:8080` 与
   `NODE_PATH=./node_modules node tests/ui_drill.mjs http://127.0.0.1:8080` 复核。
   本次实测使用本机 Python 3.11，容器为 3.12，代码未使用版本相关特性。

2. **单实例内存状态**：不支持多副本/重启保留状态，重启即回到初始演练态。作业快照
   同样只存内存；这是本地演练工具的有意取舍。

3. **模拟实现，不对接真实集群**：ConfigMap 卷挂载与环境变量注入用「创建时深拷贝
   快照」模拟，没有真实 kubelet/卷；语义（预览核对、漂移拒绝、删源后仍可查）已在
   控制面与页面做对，但不代表真实 Kubernetes API 行为。

4. **未做鉴权与多用户**：任何访问者都能操作同一份演练状态，仅供本地/内网演练。

5. **轮询而非推送**：页面每 2 秒轮询；编辑面板靠结构签名避免打断输入，键值在两次
   轮询之间的远端变化要到下次刷新才反映，对演练用途足够，未引入 WebSocket/SSE。

6. **无障碍与浏览器兼容**：仅保留基本语义标签与 `aria-live`，未做完整无障碍审计；
   页面级测试在 jsdom 中完成，未在真实 Chrome/Firefox 做视觉复核。
