# 使用的开源组件

| 组件 | 许可证 | 用在哪里 |
|---|---|---|
| Blockly 12 | Apache-2.0 | 积木编辑器（`kids/`），图片素材在 `kids/public/media` |
| Three.js | MIT | 立体接线图 |
| Vue 3、Vite | MIT | 网页 |
| esptool-js 0.7.1 | Apache-2.0 | 网页烧录 |
| Arduino core for ESP32 2.0.17、ESP-IDF | LGPL-2.1、Apache-2.0 | 固件 |
| uni-app | Apache-2.0 | 主程序 |
| OpenCascade（@bitbybit-dev/occt 1.4.0） | LGPL-2.1（带例外）、MIT | 外壳设计的 3D 内核（`box/`），未修改，许可全文随网页放在 `box/licenses` |
| JSTS 2.12 | EDL-1.0 或 EPL-1.0 | 外壳设计的平面计算 |
| @tarikjabiri/dxf 2.9 | MIT | 外壳图纸 DXF |

只引用了事实数据（针脚位置、顺序），没有使用其代码或图片：wokwi-boards、乐鑫开发板文档、各元件数据手册。
只参考了思路，没有使用素材：ESP ZeroCode、Learn ESP32（learn-esp32.vercel.app）、iot-ai-id。

## 四层次新增

| 内容 | 来源 | 许可 | 用在哪里 |
|---|---|---|---|
| 小智 AI 官方固件 v2.6.0（面包板版，128×64 屏） | https://github.com/78/xiaozhi-esp32/releases/tag/v2.6.0 | MIT，全文见 `kids/public/xiaozhi/LICENSE.txt` | 第二层“唤醒小智”，原样附带，未修改 |
| VL53L0X 驱动 | https://github.com/pololu/vl53l0x-arduino | 见 `firmware-kids/src/VL53L0X-LICENSE.txt` | 第四层激光测距 |
| 小智 MCP 接入方式 | https://github.com/78/mcp-calculator | MIT | 只参考协议，代码为自己编写 |
| 鱼缸画面 | 用户提供的网页《赛博鱼缸鱼群效果》 | 用户自有 | `firmware-kids/src/tank.h` 用 C++ 重写 |
