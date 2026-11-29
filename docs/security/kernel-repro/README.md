# 内核审查的复现脚本

[kernel-review.md](../kernel-review.md) 各条的复现，按审查时的分块放：`net/`、`fs/`、`img/`、`dev/`、`proc-*/`。对应关系见那份文档的附录。

- 在 Node 下跑：`cd` 进脚本所在目录，`node --test --test-reporter=spec <文件>`（`.mjs`、`zomb-run.ts` 直接 `node <文件>`）；有的要环境变量，附录里写着。
- 要 `npm ci` 之后的检出、Node ≥ 22.18、带 wasm32 目标的 clang（≥ 18，`CLANG=` 可指定）。`lib.ts` 把同目录的 `*.c`、`*.wat` 编进系统临时目录
  （再跑同目录的 `build.mjs`，如果有），宿主目录、卷存放处、镜像也都在临时目录里现做，不写检出。
- 脚本只打印现象，不断言；修好之后它们说明不了现状，照先前两份审查的做法删掉，由修复提交里的回归测试守着。
