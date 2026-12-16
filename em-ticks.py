"""东财逐笔成交归档的取数部分（2026-12-16 用户要求，由 em-ticks.js 调用，不单独用）。

用本机 D:\\workspace\\em-quote-sdk 的工作副本（分支 fix/live-stream-parsing，main 上的 history() 有同秒翻页漏数等问题；
SDK 由本地量化会话维护）。认证帧在 SDK 的 secrets\\cookie_frame.bin，是凭据：这里不读、不复制，QuoteSDK() 每次运行时自己现读。
历史接口只能取最近一个交易日（约次日 8:40 清掉），所以要在当天收盘后到次日早上之间跑。

用法: python em-ticks.py <输出目录> <代码列表文件>
  代码列表文件：每行一个带市场前缀的代码，如 SZ000572、SH600376
  每只写一个 <输出目录>/<6位代码>.csv.gz（表头 time,price,volume,direction,amount,seq）；
  每只处理完往标准输出打一行 JSON：{"code","ticks","volume","first","last","secs"} 或 {"code","error"}
  time 是交易所成交时间 HH:MM:SS；volume 手；direction 2 主动买、1 主动卖；seq 同一秒内的序号（0 最早），行按 (time, seq) 排好
"""
import gzip
import json
import os
import sys
import time

sys.path.insert(0, r"D:\workspace\em-quote-sdk")
from sdk import QuoteSDK  # noqa: E402

PAUSE_SEC = 1.0  # 两只之间停一下，别把行情服务器拉得太猛


def main():
    out_dir, list_file = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    with open(list_file, encoding="utf-8") as f:
        symbols = [line.strip() for line in f if line.strip()]
    sdk = QuoteSDK(verbose=False, check_proxy=False)
    for index, symbol in enumerate(symbols):
        if index:
            time.sleep(PAUSE_SEC)
        started = time.time()
        code = symbol[2:]
        try:
            ticks = sdk.history(symbol, max_pages=3000)
            temporary = os.path.join(out_dir, f"{code}.csv.gz.tmp")
            with gzip.open(temporary, "wt", encoding="utf-8", newline="") as out:
                out.write("time,price,volume,direction,amount,seq\n")
                for t in ticks:
                    out.write(f"{t.time},{t.price:.2f},{t.volume},{t.direction},{t.amount:.2f},{t.seq}\n")
            os.replace(temporary, os.path.join(out_dir, f"{code}.csv.gz"))
            result = {
                "code": code,
                "ticks": len(ticks),
                "volume": sum(t.volume for t in ticks),
                "first": ticks[0].time if ticks else None,
                "last": ticks[-1].time if ticks else None,
                "secs": round(time.time() - started, 1),
            }
        except Exception as error:  # noqa: BLE001  一只失败不影响后面的
            result = {"code": code, "error": f"{type(error).__name__}: {error}"[:300], "secs": round(time.time() - started, 1)}
        print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
