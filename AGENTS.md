# RawDesk

RawDesk 是从零重写的多 Agent 引擎和一人公司工作台。旧版（Orca 派生）在已归档的 Chaunyzhang/rawdesk-v1，本仓库不沿用它的代码。

本仓库 Chaunyzhang/rawdesk 是开源仓（MIT，首发前保持私有），放引擎、CLI、驱动、守护、进程代理、契约和安全部件，由研发维护。桌面端在闭源仓 Chaunyzhang/rawdesk-desktop，由产品那边维护，按锁定的引擎版本组装发版；CLI 的展示层由产品那边设计，经本仓 PR 合入。见 [开源与闭源的分界](docs/architecture/PROJECT_STRUCTURE.md)。

## 以什么为准

1. [docs/product/Product-Definition.md](docs/product/Product-Definition.md)、[Product-Atoms.md](docs/product/Product-Atoms.md)、[引擎原则.md](docs/product/引擎原则.md)：产品结论，最高依据。
2. [docs/architecture/](docs/architecture/README.md)：架构，从 README 读起。
3. [对齐记录.md](对齐记录.md)：老板原话里现在仍然成立的部分，按主题整理。被推翻的说法已经删掉，新的拍板直接改到对应主题下。

仓库只放定稿。调研报告、评审、草图、实验代码和运行日志这类过程材料不放进仓库；实验结论合进架构文档后才算数。2026-12-02 之前的过程材料已移出，需要查证时看 Git 提交 3902df4。
