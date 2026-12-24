#!/usr/bin/env bash
# 把一次发版的更新文件传到自建更新镜像（用户自填的更新源，见 docs/更新镜像部署.md）。
#
# 用法：update-mirror.sh <version> <notes-file> <file>...
#   <version>     版本号（不带 v），如 0.1.18-plus.7；版本说明会放到 notes/<version>.md
#   <notes-file>  Markdown 版本说明文件
#   <file>...     要上传的更新文件：*-setup.exe、*.blockmap、latest.yml 或 plus.yml
#
# 需要环境变量（GitHub Actions 的 secrets）：
#   UPDATE_HOST / UPDATE_USER / UPDATE_SSH_KEY（私钥内容）/ 可选 UPDATE_PORT（默认 22）、UPDATE_DIR（默认 /var/www/deva-update）
# 没配这些时只打印跳过说明、退出码 0：镜像没配不该把发版流程弄红，Release 照常发布。
#
# 上传顺序有讲究：先安装包与 blockmap，最后才 yml —— 客户端读到新 yml 时它指的文件必须已经在服务器上。
set -euo pipefail

if [ $# -lt 3 ]; then
  echo "用法：update-mirror.sh <version> <notes-file> <file>..." >&2
  exit 2
fi

version="$1"
notes="$2"
shift 2

if [ -z "${UPDATE_HOST:-}" ] || [ -z "${UPDATE_USER:-}" ] || [ -z "${UPDATE_SSH_KEY:-}" ]; then
  echo "未配置更新镜像（缺 UPDATE_HOST / UPDATE_USER / UPDATE_SSH_KEY），跳过上传。"
  exit 0
fi

dir="${UPDATE_DIR:-/var/www/deva-update}"
port="${UPDATE_PORT:-22}"

key_file="$(mktemp)"
trap 'rm -f "$key_file"' EXIT
printf '%s\n' "$UPDATE_SSH_KEY" > "$key_file"
chmod 600 "$key_file"

ssh_opts=(-i "$key_file" -p "$port" -o StrictHostKeyChecking=accept-new -o BatchMode=yes)
target="$UPDATE_USER@$UPDATE_HOST"

ssh "${ssh_opts[@]}" "$target" "mkdir -p '$dir/notes'"

# 安装包与 blockmap 先传，yml 最后传（yml 里引用的文件必须已经在）
for f in "$@"; do
  case "$f" in
    *.yml) ;;
    *)
      echo "上传 $f"
      scp -q -i "$key_file" -P "$port" -o StrictHostKeyChecking=accept-new -o BatchMode=yes "$f" "$target:$dir/"
      ;;
  esac
done
for f in "$@"; do
  case "$f" in
    *.yml)
      echo "上传 $f"
      scp -q -i "$key_file" -P "$port" -o StrictHostKeyChecking=accept-new -o BatchMode=yes "$f" "$target:$dir/"
      ;;
  esac
done

echo "上传版本说明 notes/$version.md"
scp -q -i "$key_file" -P "$port" -o StrictHostKeyChecking=accept-new -o BatchMode=yes "$notes" "$target:$dir/notes/$version.md"

# 清理旧文件：latest.yml / plus.yml 当前引用的文件与最近 2 个安装包保留，其余删除；版本说明留最近 12 份。
ssh "${ssh_opts[@]}" "$target" "python3 - <<'PY'
import os, re
d = '$dir'
keep = set()
for y in ('latest.yml', 'plus.yml'):
    p = os.path.join(d, y)
    if os.path.isfile(p):
        keep |= {os.path.basename(m.group(1)) for m in re.finditer(r'(?:path|url):\\s*(\\S+)', open(p).read())}
exes = sorted((f for f in os.listdir(d) if f.endswith('-setup.exe')), key=lambda f: os.path.getmtime(os.path.join(d, f)), reverse=True)
for f in exes[2:]:
    if f not in keep:
        os.remove(os.path.join(d, f))
for f in os.listdir(d):
    if f.endswith('.blockmap') and f[:-9] not in keep and not os.path.exists(os.path.join(d, f[:-9])):
        os.remove(os.path.join(d, f))
nd = os.path.join(d, 'notes')
if os.path.isdir(nd):
    ns = sorted(os.listdir(nd), key=lambda f: os.path.getmtime(os.path.join(nd, f)), reverse=True)
    for f in ns[12:]:
        os.remove(os.path.join(nd, f))
print('已保留：', ', '.join(sorted(os.listdir(d))))
PY"

echo "更新镜像已更新：$version"
