// qivi 测试发件器：node qivi-send.mjs <中文情绪> [文本]
// 用法示例：node qivi-send.mjs 开心
import WebSocket from "ws";

const mood = process.argv[2] || "开心";
const ws = new WebSocket("ws://localhost:8080/?token=local-test");
ws.on("open", () => {
  const msg = JSON.stringify({
    type: "broadcast",
    channel: "qivi",
    data: { emotion: mood, say: process.argv[3] || "", via: "test-sender" },
  });
  ws.send(msg);
  console.log("sent:", msg);
  setTimeout(() => process.exit(0), 500);
});
ws.on("error", (e) => { console.error("ws error:", e.message); process.exit(1); });
