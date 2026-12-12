# release-guard：拿不准的

先按最稳妥的做法推进了，这里列出请主会话定夺的地方。

1. **hosted 行的 `as-is` 是声明，没有逐字节核。** npm（Artistic-2.0）、certifi（MPL-2.0）按“原样放在程序包里，
   本身就是源码”判为满足弱许可的源码义务。`check.sh` 只核对宿主已附或已略、`apps/<文件>` 在；没有拿 `npm.tar.gz`、
   `python3-lib.tar.gz` 里的文件与上游发布包逐字节比。要不要加这一步（需要把两份上游包放进 inputs）？
2. **certifi 在“组件”里没有自己的行，也没有 `LICENSES/certifi/`。** 守卫只按 hosted 行的第 4 列判它的许可。
   给它补一行、补许可目录会改程序包内容，任务书说不改，所以没补。CPython 的 pip 自带的 certifi 是不是该单列，请定。
3. **“构建时”的组件不进文件。** 名字括号里写“构建时”的组件（现在只有 harfbuzz-subset）不要求出现在“文件”表里，
   守卫打印“only a build runs it”。旧守卫靠前缀把它误配到 matplotlib 的 “HarfBuzz” 上，名字改成精确匹配后才看出这一点。
   如果它其实进了某个文件，应在“文件”表补上它的名字。
4. **Ubuntu-font-1.0 归到弱许可单。** 它带“改了要换名、源码随附”的条件，放宽松单不妥，所以与 MPL、AFL、Artistic、Vim
   并列：只判它自己的模块，被略去的组件不能是它。现有表里只有 crate 用到它，结论不变。
5. **分支推送。** 本会话的环境只放行推 `task/asset-size`；推 `task/release-guard` 需要用户在会话里明确同意，
   未得到同意前提交只在本地与工作站。
