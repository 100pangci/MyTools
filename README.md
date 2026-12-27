# MyTools

<a name="project-top"></a>

<p align="center"><img src=".github/readme-banner.svg" width="100%" alt="Utilities / Scripts — Everyday tools and scripts"></p>

<p align="center"><a href="#guide-1">PowerShell</a> &nbsp; · &nbsp; <a href="#guide-2">Bat</a> &nbsp; · &nbsp; <a href="#guide-3">Python</a> &nbsp; · &nbsp; <a href="#guide-4">JS</a></p>

自用脚本与小工具。


<a name="guide-1"></a>

## PowerShell

1. [一键压缩视频](src/PowerShell/1.一键压缩视频) - 把视频放在脚本目录或其子目录，运行 `一键压缩视频.bat`。脚本优先从 `PATH` 查找 FFmpeg，也可把 `ffmpeg.exe` 放在脚本旁。默认用 CPU 编码，输出 MP4 到 `【压缩完成】`。有支持 NVENC 的 NVIDIA 显卡时可将脚本里的 `$ENCODE_MODE` 改为 `"CUDA"`。

<a name="guide-2"></a>

## Bat

1. 图种生成 - 来源不详
2. 删除🍐👁红的🐴 - 用来删掉（）网盘的智能看图。感谢：`https://xzonn.top/posts/Remove-Intelligent-Image-Viewer.html`

<a name="guide-3"></a>

## Python

按需安装各脚本列出的依赖，例如 `python -m pip install Pillow`。以下示例命令在对应脚本目录中运行。

1. [图片批量等比例缩小](src/Python/1.图片批量等比例缩小) - 需要 Pillow，默认将当前目录下图片的宽高各缩小到 50%，写入 `resized_images`。
2. [chatvveai 转 Open WebUI](src/Python/2.将chatvveai的导出格式转为Open%20WebUI的导入格式) - 将导出文件命名为 `export.json`，运行 `python chatvveai_2_openwebui.py` 后导入生成的 `openwebui_import.json`。
3. [Excel 多文件拆分合并](src/Python/3.excel多文件拆分合并) - 需要 openpyxl，处理 `.xlsx`。
4. [扫描文件树](src/Python/4.扫描文件树) - `Tree.py` 使用 psutil 枚举磁盘。`Efu_and_tree.py` 同时生成 Everything 文件列表和文本树，先按实际挂载点修改 `MOUNT_MAP`、`EFU_PATH` 和 `TREE_OUTPUT_DIR`。
5. [JP2 转 PNG](src/Python/5.jp2转png) - 需要 Pillow，运行 `python jp2_2_png.py "图片目录"`。
6. [Firefox 书签转 Tree](src/Python/6.Firefox书签转Tree) - 默认查找“书签工具栏”，详见 [My-Firefox-Bookmark-Tree](https://github.com/100pangci/My-Firefox-Bookmark-Tree)。
7. [打印机压力测试](src/Python/7.打印机压力测试) - Windows 定时打印测试页或 PDF。安装 `pypdf` 和 `reportlab`，将测试 PDF 放在脚本旁。PDF 优先使用同目录的 `SumatraPDF-64.exe`，失败后依次尝试系统关联、Firefox 和 RAW 打印。配置保存在 `printer_config.json`，开始前核对目标打印机、份数和间隔。
8. [token 浪费器](src/Python/8.token浪费器/token_shit.py) - 需要 openai 和 httpx。默认异步并发请求，也支持 `--self-dialogue` 自问自答。用 `python token_shit.py --help` 查看参数。请求持续计费，`--max-tokens` 只限制单次输出，按 Ctrl+C 结束并查看统计。

<a name="guide-4"></a>

## JS

1. 飞牛OS路径穿越文件链接补全
2. [内存替换运行内存](src/JS/2.内存替换运行内存) - 将网页中的“运行内存”替换为“内存”。
3. [百度网盘文件哈希查看器](src/JS/3.百度网盘文件哈希查看器) - 在 `pan.baidu.com` 和 `yun.baidu.com` 查看文件 MD5、精确大小和文件 ID，支持比对和导出清单。

---

<p align="center"><a href="https://github.com/100pangci">100pangci</a> &nbsp; · &nbsp; <a href="#project-top">↑ MyTools</a></p>
