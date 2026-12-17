# -*- coding: utf-8 -*-
"""把窗口表两端各内缩 N 秒，丢弃内缩后不足 min-dur 的窗口。

用途：让排班结果离窗口边界留出余量，抵抗官方口径与我们之间的几秒差异。
"""
import argparse
import csv
import datetime as dt
import io

FMT = "%Y-%m-%d %H:%M:%S"


def parse(text):
    return dt.datetime.strptime(text.strip(), FMT)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--windows", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--inset", type=float, default=10.0, help="两端各内缩的秒数")
    ap.add_argument("--min-dur", type=float, default=120.0, help="内缩后短于该值的窗口直接丢弃")
    args = ap.parse_args()

    kept = dropped = 0
    with io.open(args.windows, encoding="utf-8-sig", newline="") as src, \
            io.open(args.out, "w", encoding="utf-8", newline="") as dst:
        reader = csv.DictReader(src)
        writer = csv.DictWriter(dst, fieldnames=reader.fieldnames)
        writer.writeheader()
        for row in reader:
            a = parse(row["start_time"]) + dt.timedelta(seconds=args.inset)
            b = parse(row["end_time"]) - dt.timedelta(seconds=args.inset)
            if (b - a).total_seconds() < args.min_dur:
                dropped += 1
                continue
            row["start_time"] = a.strftime(FMT)
            row["end_time"] = b.strftime(FMT)
            writer.writerow(row)
            kept += 1
    print(f"内缩 {args.inset:g}s：保留 {kept:,} 条，丢弃 {dropped:,} 条 -> {args.out}")


if __name__ == "__main__":
    main()
