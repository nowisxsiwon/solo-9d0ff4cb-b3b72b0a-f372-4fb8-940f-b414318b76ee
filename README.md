# 预发命名空间清退演练页

本地演练工具：模拟值班员在压测开跑前核对作业环境变量、新建带卷测试作业，并在预发
环境执行一次命名空间清退。页面可直接编辑 ConfigMap 的键值/删除键；新建带卷作业时先
预览实际取值、确认启动前再核对一遍；作业创建后在卡片上展示它实际采用的键值快照，
之后即使源 ConfigMap 被编辑或在清退时先删除，仍可从未删除的作业上查到原值。清退阶段
页面持续显示**剩余资源**与**阻塞原因**，并覆盖扩展接口失联、迟到空列表、带终结器作业
等待卷清理等异常路径。

## 快速开始

```bash
docker compose up --build
# 打开 http://localhost:8080
```

停止：`docker compose down`。

无需 Docker 时也可直接运行（Python 3.10+）：

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
DRILL_NAMESPACE=drill-preview python3 -m gunicorn \
  --bind 127.0.0.1:8080 --workers 1 --threads 16 --no-control-socket app:app
```

> 必须使用 **单 worker + 多线程**。演练状态保存在进程内存里，多 worker 会各自
> 模拟一份命名空间；多线程保证延迟列举期间页面其它操作不被阻塞。

## 演练场景

命名空间默认 `drill-preview`，初始包含：

| 资源 | 类型 | 说明 |
| --- | --- | --- |
| `app-config` | ConfigMap（内置 API） | 清退开始即删除 |
| `load-test-batch` | 自定义测试作业（扩展接口） | 带终结器 `test.example.com/volume-cleanup`，须等模拟卷清理完成 |
| `smoke-check` | 自定义测试作业（扩展接口） | 无终结器，接口在线时直接回收 |

页面操作：

1. **ConfigMap 键值编辑**：在「ConfigMap 键值编辑」面板改值、新增或删除键；每次修改
   都会推进控制面 generation 并记录事件。
2. **新建带卷测试作业**：在「新建带卷测试作业」面板选一个 ConfigMap 和所需的键，先点
   **预览实际取值**，核对无误后再**确认启动**。
   - 选中的键已删除，或当前值与预览不同：确认（及预览）返回 409，页面提示重新核对，
     **本次不创建作业**；
   - 只改了**未选中**的键：选中键的预览值仍有效，作业按预览值正常启动；
   - 作业创建后，卡片显示它**实际采用的键值**（创建时快照）。之后再编辑源 ConfigMap、
     或清退开始先删掉 ConfigMap，只要作业还在，就能从作业卡片查到原值。
3. **开始清退**：命名空间进入 `Terminating`，ConfigMap 立即清理，作业交给扩展接口。
4. **切换扩展接口在线/离线**：离线时作业列 `待核`，列举请求返回 503。
5. **列举作业**：可选 0/1.5/4/8 秒延迟；延迟期间仍可切换接口、报告卷清理。
6. **报告卷清理完成**：离线时也可点，记录报告但因接口不可达不摘终结器。
7. **尝试删除命名空间**：不满足条件时被拒绝，并列出全部阻塞原因。
8. **准入测试**：清退期间新建资源应返回 403。

## 环境变量核对规则

- 预览（`/api/jobs/preview-env`）只读解析所选 ConfigMap 键的当前值；任一键不存在即
  返回 409 `ConfigMapKeyMissing`，要求重新核对。
- 确认启动（`/api/jobs/volume`）把预览键值原样回传，服务端逐键比对当前 ConfigMap：
  选中键缺失 → 409（`missing_keys`），值与预览不一致 → 409（`changed_keys`，并回带
  `current_values`）。任一情况都不创建作业。未选中键的变化不参与比对。
- 创建成功时作业固化一份环境变量快照（`env` + 源 ConfigMap 名 `env_configmap`），
  快照独立于源 ConfigMap 的后续生命周期，是清退期间查原值的唯一依据。

## 清退规则

- 清退期间（`Terminating`/`Deleted`）拒绝新建任何资源。
- ConfigMap 由内置 API 清理，**不依赖**扩展接口，接口失联时照常清空。
- 扩展接口失联时，作业无法删除/列举，状态为 `待核`，阻塞命名空间删除。
- 带终结器的作业必须先完成模拟卷清理（页面报告）才能被删除。
- 作业为空 **且** 回包可信时才算作业确认清空；可信回包要求：
  - 请求开始与结束时扩展接口都在线；
  - 请求期间控制面 `generation` 未变化（接口切换、卷清理、清退等都会推进 generation）；
  - 属于当前轮演练（未发生重置）。
  因此，离线前发起、恢复后才返回的空列表不可信，不能据此结束清退。
- ConfigMap 与作业**都确认清空**后才删除命名空间。

## 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/` | 演练页面 |
| GET | `/healthz` | 健康检查 |
| GET | `/api/state` | 完整状态：资源（含 ConfigMap 键值、作业环境变量快照）、阻塞原因、观测、事件 |
| POST | `/api/teardown` | 开始清退 |
| POST | `/api/reset` | 重置演练 |
| POST | `/api/extension` | `{"online": bool}` 切换扩展接口 |
| POST | `/api/jobs/list` | `{"delay_ms": int}` 列举作业（延迟模拟） |
| POST | `/api/jobs/<name>/volume-cleanup` | 报告模拟卷清理完成 |
| POST | `/api/namespace/delete` | 尝试删除命名空间（不满足条件返回 409 + 阻塞原因） |
| POST | `/api/resources` | `{"kind","name","finalizer"}` 准入测试 |
| POST | `/api/configmaps/<name>/keys` | `{"key","value"}` 新增/更新 ConfigMap 键 |
| POST | `/api/configmaps/<name>/keys/delete` | `{"key"}` 删除 ConfigMap 键 |
| POST | `/api/jobs/preview-env` | `{"configmap","keys"}` 预览作业将挂载的实际取值 |
| POST | `/api/jobs/volume` | `{"name","configmap","keys","preview"}` 核对预览后创建带卷作业；漂移返回 409 且不创建 |

## 测试

```bash
# 单元 + HTTP 集成测试（34 项，无需额外依赖）
python3 -m unittest discover -s tests -v

# 对着已启动的服务跑端到端演练（含 ConfigMap 编辑、预览核对、清退查值、
# 离线、迟到空列表、卷清理）
python3 scripts/smoke_drill.py http://127.0.0.1:8080

# 页面级演练（Node 20+，需可解析到 jsdom，例如先 npm install jsdom）
NODE_PATH=./node_modules node tests/ui_drill.mjs http://127.0.0.1:8080
```

## 文件结构

```
app/__init__.py        Flask 应用与 API
app/controlplane.py    线程安全的内存控制面（清退状态机、ConfigMap 编辑、预览核对、快照）
app/templates/         演练页面
app/static/            页面脚本与样式
scripts/smoke_drill.py 端到端接口演练
tests/test_drill.py    单元 + HTTP 集成测试
tests/ui_drill.mjs     jsdom 页面级演练
Dockerfile / docker-compose.yml
docs/DELIVERY.md       交付说明：实现、实测结果、余项
```
