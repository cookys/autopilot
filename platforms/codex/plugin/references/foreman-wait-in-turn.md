# 工頭在同一回合裡分段等派工

給用一般子代理當工頭的席位，在工頭提示裡引用。試行：只給 fleet-glm 席用，不划算就整份還原。

- 派工照丟背景，記下行程編號 `PID` 和截止時間 `DEADLINE`（開始時間加這筆派工自己的逾時，epoch 秒）。
- 丟出去之後留在同一回合，分段等；每段最多 570 秒（Bash 工具單次上限 600 秒，所以呼叫時 timeout 設 600000）。
- 三種結束：`0`＝派工結束，去讀結果；`10`＝這段等完還在跑，立刻再跑同一段，中間不寫回報；`20`＝到了派工自己的逾時，停止等待，以失敗交回上層，附 PID、紀錄檔路徑、已等多久，不再續等、不自己重派。
- 派工還在跑時不要結束回合。
- 下面那段只吃環境變數 `PID`、`DEADLINE`、選用的 `SEG`（預設 570；不是 1 到 570 的整數就當 570）；行程在不在用 `kill -0` 判斷，每秒以 `sleep 1` 輪詢一次、上限 `WAIT` 秒；`PID` 等於自己（`$$` 或 `${BASHPID:-$$}`）時直接以 20 交回上層，不等自己。

```bash
NOW=$(date +%s)
REM=$(( DEADLINE - NOW ))
if ! kill -0 "$PID" 2>/dev/null; then exit 0; fi
if [ "$REM" -le 0 ]; then exit 20; fi
SEG=${SEG:-570}
if ! [ "$SEG" -ge 1 ] 2>/dev/null || [ "$SEG" -gt 570 ]; then SEG=570; fi
WAIT=$REM
if [ "$SEG" -lt "$WAIT" ]; then WAIT=$SEG; fi
if [ "$PID" = "$$" ] || [ "$PID" = "${BASHPID:-$$}" ]; then exit 20; fi
ELAPSED=0
while [ "$ELAPSED" -lt "$WAIT" ]; do
  sleep 1
  ELAPSED=$(( ELAPSED + 1 ))
  if ! kill -0 "$PID" 2>/dev/null; then exit 0; fi
done
if ! kill -0 "$PID" 2>/dev/null; then exit 0; fi
if [ "$(date +%s)" -ge "$DEADLINE" ]; then exit 20; fi
exit 10
```
