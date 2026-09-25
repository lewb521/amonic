#!/usr/bin/env python3
# 枚举 A 股代码区间，用腾讯行情接口(qt.gtimg.cn, 已验证可用)反查股票名称，
# 生成完整标的列表 data/stocks_full.json。仅依赖网络，无需 baostock/同花顺授权。
import json, re, sys, time, urllib.request, urllib.parse

HOST = "https://qt.gtimg.cn/q="

# 需要枚举的代码区间 (沪市 sh / 深市 sz)
RANGES = [
    ("sh", 600000, 605999),
    ("sh", 688000, 689999),
    ("sz", 0, 0, ["000", "001", "002", "003"]),  # 深市 000/001/002/003 段
    ("sz", 300000, 301999),
]

def build_codes():
    codes = []
    # sh 连续区间
    for prefix, a, b in [("sh", 600000, 605999), ("sh", 688000, 689999), ("sz", 300000, 301999)]:
        for n in range(a, b + 1):
            codes.append(prefix + str(n))
    # sz 000/001/002/003 段 (000001-003999)
    for head in ("000", "001", "002", "003"):
        for n in range(1, 1000):
            codes.append("sz" + head + str(n).zfill(3))
    return codes

def fetch_batch(symbols):
    url = HOST + ",".join(symbols)
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Referer": "https://gu.qq.com/"})
    raw = urllib.request.urlopen(req, timeout=15).read()
    return raw.decode("gbk", "ignore")

def parse(raw):
    out = {}
    for line in raw.split(";"):
        line = line.strip()
        m = re.match(r'^v_(sh|sz)(\d{6})="(.*)"$', line)
        if not m:
            continue
        sym, code, body = m.group(1) + m.group(2), m.group(2), m.group(3)
        if not body:
            continue
        f = body.split("~")
        name = f[1] if len(f) > 1 else ""
        if not name or len(name) < 2:
            continue
        # 价格字段(第4个, index 3)必须是数字，排除指数/基金误命中
        try:
            price = float(f[3])
        except (ValueError, IndexError):
            continue
        out[sym] = {"symbol": sym, "code": code, "name": name,
                    "market": "sh" if sym.startswith("sh") else "sz"}
    return out

def main():
    codes = build_codes()
    print(f"枚举代码总数: {len(codes)}", file=sys.stderr)
    found = {}
    batch = 40
    for i in range(0, len(codes), batch):
        seg = codes[i:i + batch]
        for attempt in range(3):
            try:
                raw = fetch_batch(seg)
                found.update(parse(raw))
                break
            except Exception as e:
                if attempt == 2:
                    print(f"FAIL {seg[0]}: {e}", file=sys.stderr)
                time.sleep(0.3)
        if (i // batch) % 20 == 0:
            print(f"进度 {i}/{len(codes)} 已找到 {len(found)}", file=sys.stderr)
        time.sleep(0.04)
    # 按代码排序
    items = sorted(found.values(), key=lambda x: x["symbol"])
    with open("/workspace/ashare-sim/data/stocks_full.json", "w", encoding="utf-8") as fp:
        json.dump(items, fp, ensure_ascii=False, indent=0)
    print(f"完成: 共 {len(items)} 只股票 -> data/stocks_full.json", file=sys.stderr)

if __name__ == "__main__":
    main()
