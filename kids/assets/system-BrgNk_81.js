import{j as I,E as N,o,c,b as s,u as w,a as R,h as S,_ as F,i as k,d as g,t as m,l as B,q as L,x as P,F as h,r as E,n as C,e as O,G as D,H as M}from"./style-smvnukEx.js";const W=`/*
 * My Maker 学员工坊 · 通用固件 2.1
 * 烧录一次即可；之后积木程序通过 USB 一秒发送，保存在 Flash 里，断电不丢。最多放 5 个作品，长按 BOOT 键换下一个。
 * 与网页的对话：每行一条，回复都以 @ 开头。协议说明见 firmware-kids/README.md
 */
#include <Arduino.h>
#include <new>
#include <SPI.h>
#include <Wire.h>
#include <driver/i2s.h>
#include <esp_partition.h>
#include <mbedtls/base64.h>
#include "vm.h"
#include "tank.h"
#include "motion.h"
#include "learn.h"
#include "net.h"
#include "slots.h"
#include "faces.h"
#include "VL53L0X.h"

#define FW_VERSION "2.1.0"
#if CONFIG_IDF_TARGET_ESP32C3
#define CHIP "ESP32-C3"
#define BOOT_PIN 9
#elif CONFIG_IDF_TARGET_ESP32S3
#define CHIP "ESP32-S3"
#define BOOT_PIN 0
#else
#define CHIP "ESP32"
#define BOOT_PIN 0
#endif

enum Type : uint8_t { T_LED = 1, T_RGB, T_BUTTON, T_BUZZER, T_VIB, T_OLED, T_TFT, T_MIC, T_AMP, T_DIN, T_ADC, T_SERVO, T_AHT, T_SONAR, T_PCA, T_IMU, T_TOF };

#if CONFIG_IDF_TARGET_ESP32C3
static const size_t MAX_PROG = 20 * 1024;  // 给鱼缸和加密联网留内存
#else
static const size_t MAX_PROG = 32 * 1024;
#endif
static uint8_t* prog = nullptr;
static size_t progLen = 0;
static mm::Vm vm;
typedef mm::Tank<240, uint16_t, 2> Tank;
static Tank* tank = nullptr; static uint16_t* tankBuf = nullptr; static bool tankFast = false;
static mm::Motion motion; static mm::Gesture gest; static mm::Rl rl; static mm::Habit habit; static mm::Tune tune; static Net net; static VL53L0X tof;
static mm::Hal& board_();
static bool running = false, traceOn = false, liveOn = false;

// ---------- 对话通道：USB 与 UART0 都能用 ----------
#if CONFIG_IDF_TARGET_ESP32C3
static Stream* ports[] = {&Serial, &Serial0};
#else
static Stream* ports[] = {&Serial};
#endif
static void say(const char* fmt, ...) {
  char b[300]; va_list ap; va_start(ap, fmt); vsnprintf(b, sizeof b, fmt, ap); va_end(ap);
  for (Stream* p : ports) { p->print('@'); p->println(b); }
}

// ---------- 屏幕：1 位画布，OLED 与彩屏共用同一套画法 ----------
struct Screen {
  uint8_t fb[128 / 8 * 120]; int w = 128, h = 64; bool dirty = false, ok = false, tft = false; uint8_t addr = 0x3C, colOff = 0; int8_t cs = -1, dc = -1; bool spiOn = false;
  uint16_t fg = mm::LOOK_COLOR[0][0], bg = mm::LOOK_COLOR[0][1];  // 彩屏现在用的两种颜色
  void px(int x, int y, bool on) { if (x < 0 || y < 0 || x >= w || y >= h) return; uint8_t& b = fb[y * 16 + x / 8]; uint8_t m = 0x80 >> (x & 7); b = on ? b | m : b & ~m; }
  bool get(int x, int y) const { return fb[y * 16 + x / 8] & (0x80 >> (x & 7)); }
  void rect(int x, int y, int rw, int rh, bool on) { for (int j = y; j < y + rh; j++) for (int i = x; i < x + rw; i++) px(i, j, on); }
  void disc(int cx, int cy, int r, bool on) { for (int j = -r; j <= r; j++) for (int i = -r; i <= r; i++) if (i * i + j * j <= r * r) px(cx + i, cy + j, on); }
  void cmd(uint8_t c) { Wire.beginTransmission(addr); Wire.write(0); Wire.write(c); Wire.endTransmission(); }
  void tcmd(uint8_t c, const uint8_t* d = nullptr, size_t n = 0) {
    if (cs >= 0) digitalWrite(cs, LOW);
    digitalWrite(dc, LOW); SPI.write(c); digitalWrite(dc, HIGH); if (n) SPI.writeBytes(d, n);
    if (cs >= 0) digitalWrite(cs, HIGH);
  }
  bool beginOled(const mm::Device& d) {
    tft = false; w = 128; h = 64; colOff = d.flags & 1 ? 2 : 0;
    Wire.begin(d.pin[0], d.pin[1], 400000); Wire.setTimeOut(30);
    ok = false;
    for (uint8_t a : {0x3C, 0x3D}) { Wire.beginTransmission(a); if (Wire.endTransmission() == 0) { addr = a; ok = true; break; } }
    if (ok) for (uint8_t c : {0xAE, 0xD5, 0x80, 0xA8, 0x3F, 0xD3, 0x00, 0x40, 0x8D, 0x14, 0xAD, 0x8B, 0x20, 0x02, 0xA1, 0xC8, 0xDA, 0x12, 0x81, 0x9F, 0xD9, 0xF1, 0xDB, 0x40, 0xA4, 0xA6, 0xAF}) cmd(c);
    clear(); return ok;
  }
  bool beginTft(const mm::Device& d) {  // SCK MOSI CS DC RES BLK
    tft = true; w = 120; h = 120; cs = d.pin[2]; dc = d.pin[3];
    if (cs >= 0) { pinMode(cs, OUTPUT); digitalWrite(cs, HIGH); }
    pinMode(dc, OUTPUT); if (d.pin[5] >= 0) { pinMode(d.pin[5], OUTPUT); digitalWrite(d.pin[5], HIGH); }
    if (d.pin[4] >= 0) { pinMode(d.pin[4], OUTPUT); digitalWrite(d.pin[4], LOW); delay(20); digitalWrite(d.pin[4], HIGH); delay(120); }
    if (spiOn) { SPI.endTransaction(); SPI.end(); }  // 重新开始前必须放开上一次的占用，否则会一直等下去
    SPI.begin(d.pin[0], -1, d.pin[1], -1); spiOn = true; tankFast = false; SPI.beginTransaction(SPISettings(27000000, MSBFIRST, cs >= 0 ? SPI_MODE0 : SPI_MODE3));
    tcmd(0x01); delay(120); tcmd(0x11); delay(120);
    uint8_t cm = 0x55, md = 0; tcmd(0x3A, &cm, 1); tcmd(0x36, &md, 1); tcmd(0x21); tcmd(0x13); tcmd(0x29);
    ok = true; clear(); return true;
  }
  /** 鱼缸：一次画一条，画完一整屏再前进一帧，中间不耽误别的事 */
  void tankStep() {
    if (!tft || !ok || !tank || !tank->on) return; static int y = Tank::H; static uint32_t last = 0;
    if (!tankFast) { tankFast = true; SPI.endTransaction(); SPI.beginTransaction(SPISettings(40000000, MSBFIRST, cs >= 0 ? SPI_MODE0 : SPI_MODE3)); y = Tank::H; last = millis() - 50; }
    if (y >= Tank::H) { uint32_t n = millis(); if (n - last < 40) return; tank->tick(n - last > 120 ? 120 : n - last); last = n; y = 0; frames++; }
    tank->band(tankBuf, y, Tank::ROWS); uint8_t c[4] = {0, 0, 0, 239}, r[4] = {0, (uint8_t)y, 0, (uint8_t)(y + Tank::ROWS - 1)}; tcmd(0x2A, c, 4); tcmd(0x2B, r, 4); if (cs >= 0) digitalWrite(cs, LOW); digitalWrite(dc, LOW); SPI.write(0x2C); digitalWrite(dc, HIGH); SPI.writePixels(tankBuf, 240 * Tank::ROWS * 2); if (cs >= 0) digitalWrite(cs, HIGH); y += Tank::ROWS;
  }
  uint32_t frames = 0;
  void clear() { if (tank) tank->on = false; memset(fb, 0, sizeof fb); fg = mm::LOOK_COLOR[0][0]; bg = mm::LOOK_COLOR[0][1]; dirty = true; }
  void image(const mm::Image& m, int line) {
    if (tank && tank->on) clear();
    int y0 = line * 16; rect(0, y0, w, m.h, false); int x0 = (w - m.w) / 2; if (x0 < 0) x0 = 0; int bpl = (m.w + 7) / 8;
    for (int y = 0; y < m.h; y++) for (int x = 0; x < m.w; x++) if (m.bits[y * bpl + x / 8] & (0x80 >> (x & 7))) px(x0 + x, y0 + y, true);
    dirty = true;
  }
  void clock(int line) {
    if (tank && tank->on) clear(); time_t n = time(nullptr) + 8 * 3600; struct tm t; gmtime_r(&n, &t); static const uint16_t F[] = {0x7B6F, 0x2C97, 0x73E7, 0x73CF, 0x5BC9, 0x79CF, 0x79EF, 0x7249, 0x7BEF, 0x7BCF, 0x0410}; int d[5] = {t.tm_hour / 10, t.tm_hour % 10, 10, t.tm_min / 10, t.tm_min % 10}; if (!net.clockOk()) for (int& x : d) x = x == 10 ? 10 : 0;
    int y0 = line * 16; rect(0, y0, w, 16, false); int x0 = (w - 57) / 2; for (int k = 0; k < 5; k++) for (int r = 0; r < 15; r++) if (F[d[k]] >> (14 - r) & 1) rect(x0 + k * 12 + r % 3 * 3, y0 + r / 3 * 3, 3, 3, true); dirty = true;
  }
  void number(int32_t v, int line) {  // 3x5 数字放大 3 倍宽、3 倍高，清楚易读
    static const uint16_t F[] = {0x7B6F, 0x2C97, 0x73E7, 0x73CF, 0x5BC9, 0x79CF, 0x79EF, 0x7249, 0x7BEF, 0x7BCF, 0x01C0};
    if (tank && tank->on) clear(); char s[14]; int n = snprintf(s, sizeof s, "%ld", (long)v); int y0 = line * 16; rect(0, y0, w, 16, false); int x0 = (w - n * 12 + 3) / 2;
    for (int k = 0; k < n; k++) { uint16_t g = F[s[k] == '-' ? 10 : s[k] - '0']; for (int r = 0; r < 5; r++) for (int c = 0; c < 3; c++) if (g >> (14 - (r * 3 + c)) & 1) rect(x0 + k * 12 + c * 3, y0 + r * 3, 3, 3, true); }
    dirty = true;
  }
  void bar(int32_t pct, int line) {
    if (tank && tank->on) clear();
    pct = constrain(pct, 0, 100); int y0 = line * 16 + 2, bw = w - 8; rect(0, y0 - 2, w, 16, false); rect(4, y0, bw, 12, true); rect(5, y0 + 1, bw - 2, 10, false); rect(6, y0 + 2, (bw - 4) * pct / 100, 8, true); dirty = true;
  }
  /** 表情编号 = 风格 × 16 + 第几个表情。画法在 faces.h */
  void face(int v) {
    int look = v >> 4; if (look < 0 || look >= mm::LOOKS) look = 0;
    clear(); fg = mm::LOOK_COLOR[look][0]; bg = mm::LOOK_COLOR[look][1]; mm::Face<Screen>(*this).draw(look, v & 15); dirty = true;
  }
  void flush() {
    if (!dirty || !ok || (tank && tank->on)) return; dirty = false;
    if (!tft) {
      for (int pg = 0; pg < 8; pg++) {
        cmd(0xB0 | pg); cmd(colOff & 15); cmd(0x10 | colOff >> 4);
        for (int x = 0; x < 128; x += 16) { Wire.beginTransmission(addr); Wire.write(0x40); for (int i = 0; i < 16; i++) { uint8_t v = 0; for (int b = 0; b < 8; b++) if (get(x + i, pg * 8 + b)) v |= 1 << b; Wire.write(v); } Wire.endTransmission(); }
      }
    } else {
      uint8_t r[4] = {0, 0, 0, 239}; tcmd(0x2A, r, 4); tcmd(0x2B, r, 4); if (cs >= 0) digitalWrite(cs, LOW);
      digitalWrite(dc, LOW); SPI.write(0x2C); digitalWrite(dc, HIGH); static uint8_t ln[480];
      for (int y = 0; y < 120; y++) { for (int x = 0; x < 120; x++) { uint16_t c = get(x, y) ? fg : bg; uint8_t a = c >> 8, b = c & 255; ln[x * 4] = ln[x * 4 + 2] = a; ln[x * 4 + 1] = ln[x * 4 + 3] = b; } SPI.writeBytes(ln, 480); SPI.writeBytes(ln, 480); }
      if (cs >= 0) digitalWrite(cs, HIGH);
    }
  }
};
static Screen screen;

// ---------- 每个元件的运行状态 ----------
struct State { bool ready = false; bool level = false; uint32_t off = 0; bool last = false; uint32_t edge = 0; int32_t value = 0; uint32_t at = 0; int32_t hum = 0; };
static State st[mm::MAX_DEV];
static bool micOn = false, ampOn = false;
static int micPort = 0, ampPort = I2S_NUM_MAX - 1;

static void outPin(int8_t p, bool v) { if (p >= 0) digitalWrite(p, v); }
static void setOut(int d, bool on) { st[d].level = on; if (vm.dev[d].type == T_VIB) analogWrite(vm.dev[d].pin[0], on ? 255 : 0); else outPin(vm.dev[d].pin[0], on != (bool)(vm.dev[d].flags & 1)); }
// 核心自带的 neopixelWrite 只会初始化第一个针脚；同款 S3 板的彩灯可能在 48 或 38，这里各用一路
static void pixel(int8_t pin, uint8_t r, uint8_t g, uint8_t b) {
#ifndef MM_QEMU  // 模拟器没有这个外设
  static struct { int8_t pin; rmt_obj_t* tx; } ch[2] = {{-1, nullptr}, {-1, nullptr}};
  static rmt_data_t bits[24];
  int k = ch[0].pin == pin || ch[0].pin < 0 ? 0 : 1;
  if (ch[k].pin != pin) { if (ch[k].tx) rmtDeinit(ch[k].tx); ch[k].tx = rmtInit(pin, RMT_TX_MODE, RMT_MEM_64); ch[k].pin = pin; if (ch[k].tx) rmtSetTick(ch[k].tx, 100); }
  if (!ch[k].tx) return;
  uint32_t c = (uint32_t)g << 16 | r << 8 | b;
  for (int i = 0; i < 24; i++) { bool one = c >> (23 - i) & 1; bits[i].level0 = 1; bits[i].duration0 = one ? 8 : 4; bits[i].level1 = 0; bits[i].duration1 = one ? 4 : 8; }
  rmtWriteBlocking(ch[k].tx, bits, 24);
#endif
}
static void rgb(int d, uint32_t c) {
  uint8_t r = (c >> 16 & 255) / 5, g = (c >> 8 & 255) / 5, b = (c & 255) / 5;
  pixel(vm.dev[d].pin[0], r, g, b); if (vm.dev[d].pin[1] >= 0) pixel(vm.dev[d].pin[1], r, g, b);
}
static void micBegin(const mm::Device& d) {
  i2s_config_t c = {}; c.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX); c.sample_rate = 16000; c.bits_per_sample = I2S_BITS_PER_SAMPLE_32BIT; c.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  c.communication_format = I2S_COMM_FORMAT_STAND_I2S; c.dma_buf_count = 4; c.dma_buf_len = 256;
  i2s_pin_config_t p = {}; p.mck_io_num = I2S_PIN_NO_CHANGE; p.bck_io_num = d.pin[1]; p.ws_io_num = d.pin[0]; p.data_out_num = I2S_PIN_NO_CHANGE; p.data_in_num = d.pin[2];
  micOn = i2s_driver_install((i2s_port_t)micPort, &c, 0, nullptr) == ESP_OK && i2s_set_pin((i2s_port_t)micPort, &p) == ESP_OK;
}
static bool micAlive = false;
static void micPoll(int d) {  // 音量 0~100：对数刻度，安静约 0~15，拍手 60 以上
  static int32_t buf[256]; size_t n = 0; if (!micOn || i2s_read((i2s_port_t)micPort, buf, sizeof buf, &n, 0) != ESP_OK || !n) return;
  n /= 4; int64_t sum = 0; for (size_t i = 0; i < n; i++) sum += buf[i] >> 14; int32_t mean = sum / (int)n, pk = 0; for (size_t i = 0; i < n; i++) pk = max(pk, (int32_t)abs((buf[i] >> 14) - mean));
  if (pk > 0) micAlive = true;
  int32_t v = pk < 40 ? 0 : (int32_t)(20.0f * log10f(pk / 40.0f) * 1.6f); v = constrain(v, 0, 100); st[d].value = v > st[d].value ? v : (st[d].value * 7 + v) / 8;
}
static void ampBegin(const mm::Device& d) {
  i2s_config_t c = {}; c.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX); c.sample_rate = 16000; c.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT; c.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  c.communication_format = I2S_COMM_FORMAT_STAND_I2S; c.dma_buf_count = 4; c.dma_buf_len = 128; c.tx_desc_auto_clear = true;
  i2s_pin_config_t p = {}; p.mck_io_num = I2S_PIN_NO_CHANGE; p.bck_io_num = d.pin[0]; p.ws_io_num = d.pin[1]; p.data_out_num = d.pin[2]; p.data_in_num = I2S_PIN_NO_CHANGE;
  ampOn = i2s_driver_install((i2s_port_t)ampPort, &c, 0, nullptr) == ESP_OK && i2s_set_pin((i2s_port_t)ampPort, &p) == ESP_OK;
}
static uint32_t toneFreq = 0, toneEnd = 0; static float tonePh = 0;
static void ampPoll() {
  if (!ampOn || !toneFreq) return; if ((int32_t)(millis() - toneEnd) >= 0) { toneFreq = 0; return; }
  static int16_t b[256]; float s = 2 * PI * toneFreq / 16000.0f; for (int i = 0; i < 128; i++) { b[i * 2] = b[i * 2 + 1] = (int16_t)(sinf(tonePh) * 6000); tonePh += s; if (tonePh > 2 * PI) tonePh -= 2 * PI; }
  size_t n; for (int k = 0; k < 3; k++) i2s_write((i2s_port_t)ampPort, b, sizeof b, &n, 0);
}
static bool ahtRead(int d) {
  Wire.beginTransmission(0x38); Wire.write(0xAC); Wire.write(0x33); Wire.write((uint8_t)0); if (Wire.endTransmission()) return false; delay(80);
  if (Wire.requestFrom(0x38, 6) != 6) return false; uint8_t b[6]; for (uint8_t& x : b) x = Wire.read(); if (b[0] & 0x80) return false;
  st[d].hum = (int32_t)(((uint32_t)b[1] << 12 | b[2] << 4 | b[3] >> 4) * 100.0f / 1048576 + 0.5f); st[d].value = (int32_t)lroundf((((uint32_t)(b[3] & 15) << 16 | b[4] << 8 | b[5]) * 200.0f / 1048576) - 50); st[d].at = millis(); return true;
}

// ---------- 舵机板 PCA9685、姿态 MPU6050、激光测距 VL53L0X ----------
static int pcaDev = -1, imuDev = -1, tofDev = -1, servoDev[2] = {-1, -1};
static bool i2cPut(uint8_t a, uint8_t r, uint8_t v) { Wire.beginTransmission(a); Wire.write(r); Wire.write(v); return Wire.endTransmission() == 0; }
static bool pcaBegin() { bool ok = i2cPut(0x40, 0, 0x10) && i2cPut(0x40, 0xFE, 121) && i2cPut(0x40, 0, 0x20); delay(1); return ok && i2cPut(0x40, 0, 0xA0) && i2cPut(0x40, 1, 0x04); }
static void pcaOut(int ch, int t) { Wire.beginTransmission(0x40); Wire.write(6 + ch * 4); Wire.write((uint8_t)0); Wire.write((uint8_t)0); Wire.write(t < 0 ? 0 : t & 255); Wire.write(t < 0 ? 0x10 : t >> 8); Wire.endTransmission(); }
static void pcaRelax() { if (pcaDev >= 0 && st[pcaDev].ready) for (int c = 0; c < 16; c++) pcaOut(c, -1); }
static void pcaPoll() { static uint32_t at = 0; static int32_t last[16]; if (pcaDev < 0 || millis() - at < 20) return; at = millis(); motion.tick(at); for (int c = 0; c < 16; c++) { if (!motion.active(c)) { last[c] = -1; continue; } int32_t r = motion.raw(c); if (r == last[c]) continue; last[c] = r; pcaOut(c, (int)((500 * 64 + r * 2000 / 180) * 4096LL / (20000 * 64))); } }
struct Imu { int ax = 0, ay = 0, az = 1000, roll = 0, pitch = 0, shake = 0; uint32_t down = 0; bool fallen = false; uint32_t n = 0; } imu;
static bool imuRead() {
  Wire.beginTransmission(0x68); Wire.write(0x3B); if (Wire.endTransmission(false) || Wire.requestFrom(0x68, 6) != 6) return false; int16_t v[3]; for (int16_t& x : v) { x = Wire.read() << 8; x |= Wire.read(); } imu.ax = v[0] * 1000 / 8192; imu.ay = v[1] * 1000 / 8192; imu.az = v[2] * 1000 / 8192; imu.n++;
  float r = atan2f(imu.ay, imu.az) * 57.3f, p = atan2f(-imu.ax, sqrtf((float)imu.ay * imu.ay + (float)imu.az * imu.az)) * 57.3f; static float fr = 0, fp = 0; if (fabsf(r - fr) > 180) fr = r; fr += (r - fr) * 0.2f; fp += (p - fp) * 0.2f; imu.roll = lroundf(fr); imu.pitch = lroundf(fp);
  int m = abs((int)sqrtf((float)imu.ax * imu.ax + (float)imu.ay * imu.ay + (float)imu.az * imu.az) - 1000) / 10; if (m > 100) m = 100; imu.shake = m > imu.shake ? m : (imu.shake * 15 + m) / 16; bool d = abs(imu.roll) > 55 || abs(imu.pitch) > 55; if (!d) imu.down = 0; else if (!imu.down) imu.down = millis() | 1; imu.fallen = d && millis() - imu.down > 300; return true;
}
static bool imuBegin() { bool ok = i2cPut(0x68, 0x6B, 0) && i2cPut(0x68, 0x1C, 0x08) && i2cPut(0x68, 0x1A, 0x03); gest.clear(); return ok; }
static int recording = 0, gestLast = 0;
static void imuPoll() {
  static uint32_t at = 0; if (imuDev < 0 || !st[imuDev].ready || millis() - at < 20) return; at = millis(); if (!imuRead()) return; gest.add(imu.ax, imu.ay, imu.az);
  if (recording && --recording == 0) { uint8_t f[8]; int e = gest.feature(f); say("S %d %d %d %d %d %d %d %d %d", f[0], f[1], f[2], f[3], f[4], f[5], f[6], f[7], e); }
  static int same = 0, prev = 0; static uint32_t quiet = 0; if (!vm.nEx || recording || imu.n % 10) return; uint8_t f[8]; int e = gest.feature(f), g = e < 60 ? 0 : mm::knn(vm.ex, vm.nEx, f); same = g && g == prev ? same + 1 : 0; prev = g; if (same >= 1 && millis() > quiet) { quiet = millis() + 1200; same = 0; gestLast = g; say("G %d", g); if (running) vm.event(board_(), mm::EVT_GEST, mm::SYS, g); }
}
static int tofMm() { if (tofDev < 0 || !st[tofDev].ready) return -1; if (st[tofDev].at && millis() - st[tofDev].at < 40) return st[tofDev].value; int v = tof.readRangeContinuousMillimeters(); st[tofDev].at = millis(); st[tofDev].value = tof.timeoutOccurred() || v > 2000 ? -1 : v; return st[tofDev].value; }
static int tofAvg() { int s = 0, n = 0; for (int i = 0; i < 3; i++) { st[tofDev].at = 0; int v = tofMm(); if (v >= 0) { s += v; n++; } } return n ? s / n : -1; }
static void servoOut(int k, int deg) { ledcWrite(k, (uint32_t)((500 + constrain(deg, 0, 180) * 2000 / 180) * 16384L / 20000)); }
static void keep(const char* k, const void* p, size_t n) { Preferences f; f.begin("mmlearn", false); f.putBytes(k, p, n); f.end(); }
static void recall() { Preferences f; if (!f.begin("mmlearn", true)) return; if (f.getBytesLength("rl") == sizeof rl.q) f.getBytes("rl", rl.q, sizeof rl.q); if (f.getBytesLength("hb") == sizeof habit.v) f.getBytes("hb", habit.v, sizeof habit.v); struct { int b[3]; int32_t top; int tries; } t; if (f.getBytesLength("tu") == sizeof t) { f.getBytes("tu", &t, sizeof t); memcpy(tune.best, t.b, sizeof t.b); tune.top = t.top; tune.tries = t.tries; } f.end(); }
static void keepTune() { struct { int b[3]; int32_t top; int tries; } t; memcpy(t.b, tune.best, sizeof t.b); t.top = tune.top; t.tries = tune.tries; keep("tu", &t, sizeof t); }
static void rlRow(int s) { say("Q %d %d %d %d %d %ld %ld", s, rl.q[s][0], rl.q[s][1], rl.q[s][2], rl.q[s][3], (long)rl.steps, (long)rl.total); }
static int rlMm = -1;
static uint32_t rlTry(int eps) {
  if (rl.action >= 0) { int now = tofAvg(), d = rlMm >= 0 && now >= 0 ? rlMm - now : 0; if (abs(d) > 90) d = 0; if (abs(d) < 2) d = 0; int s = rl.prev; rl.learn(d); rlMm = now; if (liveOn) rlRow(s); if (rl.steps % 50 == 0) keep("rl", rl.q, sizeof rl.q); } else rlMm = tofAvg();
  rl.choose(constrain(eps, 0, 100)); servoOut(0, rl.armDeg()); servoOut(1, rl.handDeg()); return 260;
}

static void allOff() {
  if (tank) tank->on = false; motion.stop(); pcaRelax(); net.running = false;
  for (int d = 0; d < vm.nDev; d++) switch (vm.dev[d].type) { case T_LED: case T_BUZZER: case T_VIB: if (st[d].ready) setOut(d, false); break; case T_RGB: rgb(d, 0); break; }
  toneFreq = 0;
}
static void setupDevices() {
  if (micOn) { i2s_driver_uninstall((i2s_port_t)micPort); micOn = false; }
  if (ampOn) { i2s_driver_uninstall((i2s_port_t)ampPort); ampOn = false; }
  screen.ok = false; micAlive = false; pcaDev = imuDev = tofDev = servoDev[0] = servoDev[1] = -1; motion.reset(); rl.action = -1; rl.sign = 1; rl.arm = rl.hand = 2; rl.steps = rl.total = 0; gestLast = 0; rlMm = -1; rl.rng.s = esp_random() | 1; habit.rng.s = esp_random() | 1; tune.rng.s = esp_random() | 1; recall();
  for (int d = 0; d < vm.nDev; d++) {
    const mm::Device& v = vm.dev[d]; st[d] = State(); st[d].ready = true;
    switch (v.type) {
      case T_LED: case T_BUZZER: case T_VIB: pinMode(v.pin[0], OUTPUT); setOut(d, false); break;
      case T_RGB: rgb(d, 0); break;
      case T_BUTTON: pinMode(v.pin[0], v.flags & 1 ? INPUT_PULLUP : INPUT_PULLDOWN); break;
      case T_DIN: pinMode(v.pin[0], v.flags & 2 ? INPUT_PULLUP : INPUT); if (v.flags & 4) { delay(5); int n = 0; for (int i = 0; i < 15; i++) { n += digitalRead(v.pin[0]); delay(2); } st[d].hum = n > 7; } break;  // 倾斜模块：开机时的样子算“放平”
      case T_OLED: screen.beginOled(v); break;
      case T_TFT: screen.beginTft(v); break;
      case T_MIC: micBegin(v); break;
      case T_AMP: ampBegin(v); break;
      case T_SERVO: { int k = servoDev[0] < 0 ? 0 : 1; servoDev[k] = d; ledcSetup(k, 50, 14); ledcAttachPin(v.pin[0], k); servoOut(k, 90); break; }
      case T_PCA: Wire.begin(v.pin[0], v.pin[1], 400000); Wire.setTimeOut(30); pcaDev = d; st[d].ready = pcaBegin(); break;
      case T_IMU: Wire.begin(v.pin[0], v.pin[1], 400000); Wire.setTimeOut(30); imuDev = d; st[d].ready = imuBegin(); break;
      case T_TOF: Wire.begin(v.pin[0], v.pin[1], 400000); Wire.setTimeOut(30); tofDev = d; tof.setTimeout(120); st[d].ready = tof.init(); if (st[d].ready) { tof.setMeasurementTimingBudget(33000); tof.startContinuous(); } break;
      case T_AHT: Wire.begin(v.pin[0], v.pin[1], 400000); Wire.setTimeOut(30); break;
      case T_SONAR: pinMode(v.pin[0], OUTPUT); pinMode(v.pin[1], INPUT); break;
    }
  }
}

struct Board : mm::Hal {
  uint32_t now() override { return millis(); }
  int32_t random(int32_t lo, int32_t hi) override { return lo + (int32_t)(esp_random() % (uint32_t)(hi - lo + 1)); }
  uint32_t act(uint8_t d, uint8_t fn, const int32_t* a) override {
    if (traceOn) say("A %u %d %d %ld %ld %ld %ld %ld", (unsigned)millis(), d, fn, (long)a[0], (long)a[1], (long)a[2], (long)a[3], (long)a[4]);
    const mm::Device& v = vm.dev[d < vm.nDev ? d : 0];
    switch (fn) {
      case 0: setOut(d, a[0]); return 0;
      case 1: setOut(d, !st[d].level); return 0;
      case 2: rgb(d, a[0]); return 0;
      case 3: { uint32_t ms = constrain(a[0], 0, 10000); setOut(d, true); st[d].off = millis() + ms; if (!st[d].off) st[d].off = 1; return ms; }
      case 4: st[d].level = a[0] > 0; analogWrite(v.pin[0], constrain(a[0], 0, 100) * 255 / 100); return 0;
      case 5: screen.clear(); return 0;
      case 6: if (a[0] >= 0 && a[0] < vm.nImg) screen.image(vm.img[a[0]], constrain(a[1], 0, screen.h / 16 - 1)); return 0;
      case 7: screen.number(a[0], constrain(a[1], 0, screen.h / 16 - 1)); return 0;
      case 8: screen.face(a[0]); return 0;
      case 9: screen.bar(a[0], constrain(a[1], 0, screen.h / 16 - 1)); return 0;
      case 10: { uint32_t ms = constrain(a[1], 0, 10000); toneFreq = constrain(a[0], 60, 4000); toneEnd = millis() + ms; return ms; }
      case 11: servoOut(d == servoDev[1] ? 1 : 0, a[0]); return 0;
      case 32: if (!tank) { tankBuf = (uint16_t*)malloc(240 * Tank::ROWS * 2); tank = new (std::nothrow) Tank(); if (!tank || !tankBuf) { say("E memory"); delete tank; free(tankBuf); tank = nullptr; tankBuf = nullptr; return 0; } } tank->reset(a[0], esp_random()); return 0;
      case 39: motion.move(a[0], a[1], 0, millis()); return 0;
      case 40: { uint32_t ms = constrain(a[2], 0, 10000); motion.move(a[0], a[1], ms, millis()); return ms; }
      case 41: { uint32_t ms = constrain(a[1], 0, 10000); motion.pose(a[0], ms, millis()); return ms; }
      case 42: return motion.walk(a[0], a[1], millis());
      case 43: if (a[0] >= 0 && a[0] < 16) motion.trim[a[0]] = constrain(a[1], -40, 40); return 0;
      case 44: motion.stride = constrain(a[0], 0, 60); motion.period = constrain(a[1], 300, 3000); return 0;
      case 45: say("D %ld %ld", (long)a[0], (long)a[1]); return 0;
      case 46: net.connect(); return 0;
      case 47: net.weather(a[0], a[1], a[2]); return 0;
      case 48: screen.clock(constrain(a[0], 0, screen.h / 16 - 1)); return 0;
      case 49: rl.forget(); keep("rl", rl.q, sizeof rl.q); if (liveOn) for (int i = 0; i < 25; i++) rlRow(i); return 0;
      case 50: return rlTry(a[0]);
      case 51: rl.sign = a[0] < 0 ? -1 : 1; return 0;
      case 52: tune.next(); motion.stride = tune.cand[0]; motion.period = tune.cand[1]; motion.bias = tune.cand[2]; return 0;
      case 53: if (tune.score(a[0])) keepTune(); motion.stride = tune.best[0]; motion.period = tune.best[1]; motion.bias = tune.best[2]; say("U %d %d %d %ld %d", tune.best[0], tune.best[1], tune.best[2], (long)tune.top, tune.tries); return 0;
      case 54: habit.score(a[0]); keep("hb", habit.v, sizeof habit.v); say("H %d %d %d %d", habit.v[0] / 64, habit.v[1] / 64, habit.v[2] / 64, habit.v[3] / 64); return 0;
      case 55: habit.forget(); tune.forget(); keep("hb", habit.v, sizeof habit.v); keepTune(); return 0;
      case 56: { uint32_t ms = constrain(a[4], 0, 10000); motion.pose4(a, ms, millis()); return ms; }
      case 58: motion.ease = a[0]; return 0;
    }
    if (tank) switch (fn) {
      case 33: tank->add(a[0], constrain(a[1], 0, 14)); break; case 34: tank->speed = constrain(a[0], 0, 300); break; case 35: tank->feed(constrain(a[0], 0, 12)); break; case 36: tank->tilt(a[0]); break;
      case 37: tank->mood = constrain(a[0], 0, 2); break; case 38: tank->hearts = constrain(a[0], 0, 5); break; case 57: tank->hud = a[0]; tank->hudOn = true; break; case 59: tank->gather(); break; case 60: tank->scatter(); break; case 61: tank->refill(); break;
    }
    return 0;
  }
  int32_t read(uint8_t d, uint8_t fn, const int32_t* a) override {
    switch (fn) {
      case 22: return tank ? tank->eaten : 0; case 23: return tank ? tank->left() : 0; case 71: return tank ? tank->water() : 0;
      case 24: return imu.roll; case 25: return imu.pitch; case 26: return imu.fallen; case 27: return imu.shake; case 28: return net.busy; case 29: return net.up(); case 30: return tofMm(); case 31: return rl.steps;
      case 64: { time_t n = time(nullptr) + 8 * 3600; struct tm t; gmtime_r(&n, &t); if (!net.clockOk()) return 0; int k[6] = {t.tm_hour, t.tm_min, t.tm_sec, t.tm_mon + 1, t.tm_mday, t.tm_wday ? t.tm_wday : 7}; return k[constrain(a[0], 0, 5)]; }
      case 65: return a[0] == 0 ? net.temp : a[0] == 1 ? net.hum : a[0] == 2 ? net.rain : net.wxOk; case 66: return habit.pick(a[0], a[1]); case 67: return gestLast; case 68: return rl.total;
      case 69: return a[0] >= 0 && a[0] < 3 ? tune.best[a[0]] : tune.top < -999999 ? 0 : tune.top; case 70: return net.mcpOk;
    }
    if (d >= vm.nDev) return 0; const mm::Device& v = vm.dev[d];
    switch (v.type) {
      case T_BUTTON: case T_DIN: return digitalRead(v.pin[0]) != (v.flags & 4 ? st[d].hum : v.flags & 1);
      case T_ADC: return analogRead(v.pin[0]) * 100 / 4095;
      case T_MIC: return st[d].value;
      case T_AHT: if (!st[d].at || millis() - st[d].at > 1500) ahtRead(d); return fn == 20 ? st[d].hum : st[d].value;
      case T_SONAR: { if (st[d].at && millis() - st[d].at < 60) return st[d].value; digitalWrite(v.pin[0], LOW); delayMicroseconds(3); digitalWrite(v.pin[0], HIGH); delayMicroseconds(10); digitalWrite(v.pin[0], LOW); uint32_t us = pulseIn(v.pin[1], HIGH, 25000); st[d].value = us ? us / 58 : 400; st[d].at = millis(); return st[d].value; }
      case T_IMU: return imu.roll; case T_TOF: return tofMm(); case T_PCA: return motion.angle(0);
      default: return st[d].level;
    }
  }
};
static Board board; static mm::Hal& board_() { return board; }
static int32_t peek(int d, uint8_t fn) { int32_t a[6] = {0}; return board.read(d, fn, a); }

// ---------- 程序保存 ----------
static const esp_partition_t* store() { return esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_SPIFFS, nullptr); }
struct BoardFlash : mm::Flash {
  bool read(uint32_t at, void* to, size_t n) override { const esp_partition_t* p = store(); return p && esp_partition_read(p, at, to, n) == ESP_OK; }
  bool write(uint32_t at, const void* from, size_t n) override { const esp_partition_t* p = store(); return p && esp_partition_write(p, at, from, n) == ESP_OK; }
  bool erase(uint32_t at, size_t n) override { const esp_partition_t* p = store(); return p && esp_partition_erase_range(p, at, n) == ESP_OK; }
};
static BoardFlash flash; static mm::Slots slots(flash); static int cur = 0;  // cur：现在用的是第几个位置，从 0 数起
static void keepCur() { Preferences f; f.begin("mmslot", false); f.putUChar("cur", cur); f.end(); }
static void recallCur() { Preferences f; if (f.begin("mmslot", true)) { cur = f.getUChar("cur", 0) % mm::Slots::N; f.end(); } }
static bool loadProg() { progLen = slots.load(cur, prog, MAX_PROG); return progLen > 0; }
static void startVm() { std::vector<std::string> w; for (int i = 0; i < vm.nStr; i++) w.emplace_back((const char*)vm.str[i].p, vm.str[i].len); net.running = true; net.startMcp(w); vm.start(board); running = true; }
static int begin(bool run) { running = false; allOff(); int e = vm.load(prog, progLen); if (e) return e; setupDevices(); if (run) startVm(); return 0; }

// ---------- 换作品：长按 BOOT 键 2 秒 ----------
/** 彩屏作品把 BOOT 的针脚拿去接屏幕了，运行时不能当按键用 */
static bool bootTaken() { for (int d = 0; d < vm.nDev; d++) if (vm.dev[d].type != T_BUTTON) for (int8_t p : vm.dev[d].pin) if (p == BOOT_PIN) return true; return false; }
static bool bootDown() { return digitalRead(BOOT_PIN) == LOW; }
/** 记住新位置再重启：所有针脚和屏幕都从头来过，和刚通电一样干净 */
static void restartTo(int i) {
  running = false; vm.stop(); cur = i; keepCur();
  if (!bootTaken()) for (uint32_t t = millis(); bootDown() && millis() - t < 10000;) delay(10);  // 等手松开
  delay(80); ESP.restart();
}
static void switchNext() {
  int to = slots.next(cur); if (to == cur) return;
  running = false; vm.stop(); allOff(); say("SWITCH %d", to + 1);
  if (screen.ok) { screen.clear(); screen.number(to + 1, 1); screen.flush(); }  // 屏幕上先显示“第几个”
  for (int d = 0; d < vm.nDev; d++) if (vm.dev[d].type == T_LED) { for (int i = 0; i <= to; i++) { setOut(d, true); delay(150); setOut(d, false); delay(200); } break; }  // 小灯闪几下就是第几个
  restartTo(to);
}
static void bootPoll(uint32_t now) {
  static uint32_t since = 0; static bool armed = false; if (bootTaken()) return;
  if (!bootDown()) { armed = true; since = 0; } else if (armed) { if (!since) since = now | 1; else if (now - since > 2000) { armed = false; switchNext(); } }
}
/** BOOT 针脚被屏幕占用的作品：在启动前留 1.5 秒，这时按一下就换 */
static void bootWindow() {
  if (!bootTaken() || slots.next(cur) == cur) return;
  pinMode(BOOT_PIN, INPUT_PULLUP); delay(5);
  for (uint32_t t = millis(); millis() - t < 1500; delay(5)) if (bootDown()) { vm.nDev = 0; restartTo(slots.next(cur)); }
}

// ---------- 自检：能自动判断的给结论，看得见听得见的请人确认 ----------
static void selfTest() {
  running = false; vm.stop(); allOff(); setupDevices();
  for (int d = 0; d < vm.nDev; d++) {
    const mm::Device& v = vm.dev[d]; const char* r = "ask"; int32_t val = 0;
    switch (v.type) {
      case T_LED: for (int i = 0; i < 3; i++) { setOut(d, true); delay(200); setOut(d, false); delay(150); } break;
      case T_RGB: for (uint32_t c : {0xFF0000, 0x00FF00, 0x0000FF}) { rgb(d, c); delay(300); } rgb(d, 0); break;
      case T_BUZZER: setOut(d, true); delay(250); setOut(d, false); break;
      case T_VIB: setOut(d, true); delay(500); setOut(d, false); break;
      case T_OLED: r = screen.ok ? "ok" : "fail"; val = screen.ok ? screen.addr : 0; if (screen.ok) { screen.face(0); screen.flush(); } break;
      case T_TFT: screen.face(0); screen.flush(); break;
      case T_MIC: { uint32_t t = millis(); while (millis() - t < 600) { micPoll(d); delay(5); } r = micAlive ? "ok" : "fail"; val = st[d].value; break; }
      case T_AMP: r = ampOn ? "ask" : "fail"; if (ampOn) { toneFreq = 660; toneEnd = millis() + 500; while (toneFreq) { ampPoll(); delay(2); } } break;
      case T_AHT: delay(50); r = ahtRead(d) ? "ok" : "fail"; val = st[d].value; break;
      case T_SONAR: st[d].at = 0; val = peek(d, 21); r = val < 400 ? "ok" : "fail"; break;
      case T_BUTTON: r = "press"; val = peek(d, 16); break;
      case T_SERVO: for (int a : {60, 120, 90}) { servoOut(d == servoDev[1] ? 1 : 0, a); delay(350); } break;
      case T_PCA: r = st[d].ready ? "ask" : "fail"; if (st[d].ready) for (int c = 0; c < 4; c++) for (int a : {75, 105, 90}) { motion.move(c, a, 150, millis()); for (uint32_t t = millis(); millis() - t < 220;) { pcaPoll(); delay(5); } } break;
      case T_IMU: r = st[d].ready && imuRead() ? "ok" : "fail"; val = imu.az; break;
      case T_TOF: r = st[d].ready ? "ok" : "fail"; val = st[d].ready ? tofAvg() : 0; break;
      default: val = peek(d, 16); break;
    }
    say("T %d %s %ld", d, r, (long)val);
  }
  say("TDONE %d", vm.nDev);
}

// ---------- 命令 ----------
static size_t upLen = 0;
static void hello() { say("HELLO %s %s %d %u", FW_VERSION, CHIP, vm.loaded ? 1 : 0, vm.loaded ? (unsigned)(prog[progLen - 2] | prog[progLen - 1] << 8) : 0u); }
/** 每个有作品的位置报一行：位置 字节数 校验 名字 元件表（后两项是 base64，没有时为 -） */
static void listSlots() {
  for (int i = 0; i < mm::Slots::N; i++) {
    size_t size = slots.size(i), n = 0, m = 0; if (!size) continue;
    char name[mm::Slots::NAME + 1]; uint8_t dv[mm::MAX_DEV * 8]; char a[72] = "-", b[136] = "-"; slots.name(i, name); int k = slots.devices(i, dv, mm::MAX_DEV);
    if (name[0]) { mbedtls_base64_encode((uint8_t*)a, sizeof a - 1, &n, (const uint8_t*)name, strlen(name)); a[n] = 0; }
    if (k) { mbedtls_base64_encode((uint8_t*)b, sizeof b - 1, &m, dv, k * 8); b[m] = 0; }
    say("P %d %u %u %s %s", i + 1, (unsigned)size, slots.crc(i), a, b);
  }
  say("LIST %d %d", cur + 1, mm::Slots::N);
}
static int slotArg(const char* s) { int i = atoi(s) - 1; return i >= 0 && i < mm::Slots::N ? i : -1; }
static void command(char* s) {
  if (!strcmp(s, "PING")) hello();
  else if (!strncmp(s, "L0", 2)) { running = false; vm.stop(); allOff(); vm.loaded = false; upLen = 0; say("K 0"); }
  else if (!strncmp(s, "L+", 2)) { size_t n = 0; if (mbedtls_base64_decode(prog + upLen, MAX_PROG - upLen, &n, (const uint8_t*)s + 2, strlen(s + 2))) { say("E upload"); return; } upLen += n; say("K %u", (unsigned)upLen); }
  else if (!strncmp(s, "L!", 2)) {  // L! 存回现在的位置；L! 3 <base64 名字> 存到第 3 个位置
    int to = s[2] ? slotArg(s + 3) : cur; char name[mm::Slots::NAME + 1] = ""; if (to < 0) { say("E slot"); return; }
    if (s[2]) { char* p = strchr(s + 3, ' '); size_t n = 0; if (p && !mbedtls_base64_decode((uint8_t*)name, sizeof name - 1, &n, (const uint8_t*)p + 1, strlen(p + 1))) name[n] = 0; else name[0] = 0; } else slots.name(to, name);
    progLen = upLen; int e = progLen ? begin(false) : 9; if (e) { say("E program %d", e); return; } bool kept = slots.save(to, prog, progLen, name); if (kept) { cur = to; keepCur(); } startVm(); say(kept ? "SAVED %u" : "UNSAVED %u", (unsigned)progLen); }
  else if (!strcmp(s, "LIST")) listSlots();
  else if (!strncmp(s, "USE ", 4)) { int i = slotArg(s + 4); if (!slots.size(i)) { say("E slot"); return; } say("SWITCH %d", i + 1); allOff(); delay(100); restartTo(i); }
  else if (!strncmp(s, "DEL ", 4)) { int i = slotArg(s + 4); if (i < 0) { say("E slot"); return; } if (i == cur) { running = false; vm.stop(); allOff(); vm.loaded = false; } say(slots.clear(i) ? "DELETED %d" : "E slot", i + 1); }
  else if (!strcmp(s, "RUN")) { int e = vm.loaded ? begin(true) : 9; if (e) say("E program %d", e); else say("RUNNING"); }
  else if (!strcmp(s, "STOP")) { running = false; vm.stop(); allOff(); say("STOPPED"); }
  else if (!strcmp(s, "TEST")) { if (vm.loaded) selfTest(); else say("E program 9"); }
  else if (!strncmp(s, "TRACE", 5)) { traceOn = s[6] == '1'; say("TRACE %d", traceOn); }
  else if (!strncmp(s, "LIVE", 4)) { liveOn = s[5] == '1'; say("LIVE %d", liveOn); if (liveOn && servoDev[1] >= 0 && tofDev >= 0) for (int i = 0; i < 25; i++) rlRow(i); }
  else if (!strcmp(s, "SAMPLE")) { if (imuDev < 0) say("E imu"); else { gest.clear(); recording = 50; say("REC"); } }
  else if (!strncmp(s, "WIFI ", 5)) { char* p = strchr(s + 5, ' '); static char a[72], b[136]; size_t n = 0, m = 0; if (!p) { say("E wifi"); return; } *p++ = 0; if (mbedtls_base64_decode((uint8_t*)a, 71, &n, (uint8_t*)s + 5, strlen(s + 5)) || !n || (*p && mbedtls_base64_decode((uint8_t*)b, 135, &m, (uint8_t*)p, strlen(p)))) { say("E wifi"); return; } a[n] = 0; b[m] = 0; net.saveWifi(a, b); memset(b, 0, sizeof b); say("WIFI saved"); }
  else if (!strncmp(s, "MCP ", 4)) { static char u[760]; size_t n = 0; if (mbedtls_base64_decode((uint8_t*)u, 759, &n, (uint8_t*)s + 4, strlen(s + 4)) || n < 10) { say("E mcp"); return; } u[n] = 0; if (strncmp(u, "wss://", 6)) { say("E mcp"); return; } net.saveMcp(u); say("MCP saved"); }
  else if (!strcmp(s, "FORGET")) { net.forget(); say("FORGOT"); }
  else if (!strcmp(s, "MEM")) say("MEM %u %u %u", (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getMaxAllocHeap(), (unsigned)screen.frames);
  else if (!strcmp(s, "NET")) say("NET %d %d %d %d", net.saved(), net.up(), net.hasMcp(), (int)net.mcpOk);
  else if (*s) say("E command");
}
static void pollPorts() {
  static char line[2][1200]; static size_t n[2] = {0, 0}; int i = 0;
  for (Stream* p : ports) {
    while (p->available()) { char c = p->read(); if (c == '\\n' || c == '\\r') { if (n[i]) { line[i][n[i]] = 0; n[i] = 0; command(line[i]); } } else if (n[i] < sizeof line[i] - 1) line[i][n[i]++] = c; else n[i] = 0; }
    i++;
  }
}

void setup() {
  Serial.setRxBufferSize(4096);
#if CONFIG_IDF_TARGET_ESP32C3
  Serial.setTxBufferSize(2048);
#endif
  Serial.begin(115200);
#if CONFIG_IDF_TARGET_ESP32C3
  Serial.setTxTimeoutMs(20);  // 不能设 0：核心库的重试计数会回绕，网页不读数据时会一直卡住
  Serial0.setRxBufferSize(4096); Serial0.begin(115200); Serial0.setRxFIFOFull(1);
#endif
  Wire.setBufferSize(64); prog = (uint8_t*)calloc(1, MAX_PROG); delay(200);
  esp_reset_reason_t why = esp_reset_reason(); bool crashed = why == ESP_RST_PANIC || why == ESP_RST_TASK_WDT || why == ESP_RST_INT_WDT;
  bool brown = why == ESP_RST_BROWNOUT;
  pinMode(BOOT_PIN, INPUT_PULLUP); recallCur();
  for (int k = 0; k < mm::Slots::N; k++) {  // 现在这个位置空着或坏了，就往后找一个能用的
    if (loadProg()) { int e = vm.load(prog, progLen); if (!e) { bootWindow(); begin(!crashed); break; } say("E program %d", e); }
    int to = slots.next(cur); if (to == cur) break; cur = to;
  }
  hello(); if (crashed) say("SAFE"); if (brown) say("POWER");
}

void loop() {
  pollPorts(); uint32_t now = millis(); bootPoll(now);
  for (int d = 0; d < vm.nDev; d++) {
    if (!st[d].ready) continue; const mm::Device& v = vm.dev[d];
    if (st[d].off && (int32_t)(now - st[d].off) >= 0) { st[d].off = 0; setOut(d, false); }
    if (v.type == T_BUTTON || v.type == T_DIN) { bool p = peek(d, 16); if (p != st[d].last && now - st[d].edge > 25) { st[d].last = p; st[d].edge = now; say("B %d %d", d, p); if (running) vm.event(board, p ? mm::EVT_DOWN : mm::EVT_UP, d, p); } }
    if (v.type == T_MIC) { micPoll(d); if (running) vm.event(board, mm::EVT_LOUD, d, st[d].value); }
  }
  imuPoll(); pcaPoll(); for (int c; (c = net.called()) >= 0;) { say("C %d", c); if (running) vm.event(board, mm::EVT_VOICE, mm::SYS, c); }
  if (running) vm.step(board); screen.tankStep();
  ampPoll(); static uint32_t fl = 0; if (now - fl > 40) { fl = now; screen.flush(); }
  static uint32_t lv = 0; if (liveOn && now - lv > 250) { lv = now; for (int d = 0; d < vm.nDev; d++) if (vm.dev[d].type >= T_BUTTON && vm.dev[d].type != T_OLED && vm.dev[d].type != T_TFT && vm.dev[d].type != T_AMP && vm.dev[d].type != T_SERVO && vm.dev[d].type != T_PCA) say("V %d %ld", d, (long)peek(d, 19)); }
  delay(1);
}
`,q=`/*
 * My Maker 积木虚拟机（板子、电脑测试共用同一份代码，不依赖 Arduino）
 * 积木在网页里编译成一段数据，这里负责解释执行；因此孩子改程序不需要重新编译固件。
 * 数据格式见 kids/src/core/program.js，两边必须保持一致（tests 里有对照测试）。
 */
#pragma once
#include <stdint.h>
#include <string.h>

namespace mm {

enum Op : uint8_t {
  HALT = 0, PUSH8 = 1, PUSH32 = 2, LOADV = 3, STOREV = 4,
  ADD = 0x10, SUB, MUL, DIV, MOD, LT, GT, EQ, AND, OR, NOT, RAND,
  JMP = 0x20, JZ = 0x21,
  WAIT = 0x30, TIMER = 0x31, TIMER0 = 0x32,
  DEV = 0x40,
};
enum Evt : uint8_t { EVT_START = 0, EVT_DOWN = 1, EVT_LOUD = 2, EVT_UP = 3, EVT_VOICE = 4, EVT_GEST = 5 };
/** 不占针脚的功能（联网、鱼缸、学习）用这个编号代替元件序号 */
static const uint8_t SYS = 0xF0;

struct Device { uint8_t type; uint8_t flags; int8_t pin[6]; };
struct Image { uint8_t w, h; const uint8_t* bits; };

/** 硬件层：板子上是真实引脚，测试里只打印 */
struct Hal {
  virtual ~Hal() {}
  virtual uint32_t now() = 0;
  virtual int32_t random(int32_t lo, int32_t hi) = 0;
  /** 执行动作；返回这段脚本需要等待的毫秒数（例如蜂鸣 200ms） */
  virtual uint32_t act(uint8_t dev, uint8_t fn, const int32_t* a) = 0;
  virtual int32_t read(uint8_t dev, uint8_t fn, const int32_t* a) = 0;
};

static const int MAX_DEV = 12, MAX_IMG = 48, MAX_VAR = 48, MAX_SCR = 16, STACK = 24, MAX_STR = 16, MAX_EX = 80;

/** 每个函数的参数个数。0~15 和 32~63 是动作；16~31 和 64~79 是读取，有返回值 */
inline int argcOf(uint8_t fn) {
  static const uint8_t n[] = {1, 0, 1, 1, 1, 0, 2, 2, 1, 2, 2, 1}, m[] = {1, 2, 1, 1, 1, 1, 1, 2, 3, 2, 2, 2, 2, 2, 0, 3, 1, 0, 1, 1, 0, 1, 1, 0, 5, 1, 1, 0, 0, 0}, k[] = {1, 1, 2, 0, 0, 1, 0, 0};
  if (fn < 32) return fn < sizeof(n) ? n[fn] : 0;
  if (fn < 64) return fn - 32u < sizeof(m) ? m[fn - 32] : 0;
  return fn - 64u < sizeof(k) ? k[fn - 64] : 0;
}
inline bool isRead(uint8_t fn) { return (fn >= 16 && fn < 32) || fn >= 64; }

inline uint16_t crc16(const uint8_t* p, size_t n) {
  uint16_t c = 0xFFFF;
  while (n--) {
    c ^= (uint16_t)(*p++) << 8;
    for (int i = 0; i < 8; i++) c = c & 0x8000 ? (c << 1) ^ 0x1021 : c << 1;
  }
  return c;
}

class Vm {
 public:
  Device dev[MAX_DEV]; uint8_t nDev = 0;
  Image img[MAX_IMG]; uint8_t nImg = 0;
  /** 小智能听懂的话（UTF-8，不带结尾 0）和教给板子的例子（每条 9 字节） */
  struct Str { uint8_t len; const uint8_t* p; } str[MAX_STR]; uint8_t nStr = 0; const uint8_t* ex = nullptr; uint8_t nEx = 0;
  bool loaded = false;

  /** 解析并校验一份程序；任何越界或校验不符都拒绝。返回 0 表示成功 */
  int load(const uint8_t* b, size_t size) {
    loaded = false; nDev = nImg = nScr = nStr = nEx = 0;
    if (size < 12 || memcmp(b, "MMP2", 4)) return 1;
    size_t len = b[4] | b[5] << 8;
    if (len > size || len < 12) return 2;
    if (crc16(b, len - 2) != (b[len - 2] | b[len - 1] << 8)) return 3;
    const uint8_t *p = b + 6, *end = b + len - 2;
    auto left = [&](size_t n) { return (size_t)(end - p) >= n; };
    if (!left(1)) return 4;
    uint8_t d = *p++;
    if (d > MAX_DEV || !left(d * 8u)) return 4;
    for (int i = 0; i < d; i++) { dev[i].type = *p++; dev[i].flags = *p++; for (int k = 0; k < 6; k++) dev[i].pin[k] = (int8_t)*p++; }
    if (!left(1)) return 5;
    uint8_t m = *p++;
    if (m > MAX_IMG) return 5;
    for (int i = 0; i < m; i++) {
      if (!left(2)) return 5;
      img[i].w = *p++; img[i].h = *p++; img[i].bits = p;
      size_t n = (size_t)((img[i].w + 7) / 8) * img[i].h;
      if (!left(n)) return 5;
      p += n;
    }
    if (!left(2)) return 6;
    nVar = *p++;
    uint8_t s = *p++;
    if (nVar > MAX_VAR || s > MAX_SCR || !left(s * 6u + 2)) return 6;
    for (int i = 0; i < s; i++) {
      scr[i].evt = p[0]; scr[i].dev = p[1]; scr[i].param = (int16_t)(p[2] | p[3] << 8); scr[i].entry = p[4] | p[5] << 8; p += 6;
    }
    codeLen = p[0] | p[1] << 8; p += 2;
    if (!left(codeLen)) return 7;
    code = p; p += codeLen;
    uint8_t ns = 0, ne = 0;
    if (left(1)) {
      ns = *p++; if (ns > MAX_STR) return 9;
      for (int i = 0; i < ns; i++) { if (!left(1)) return 9; str[i].len = *p++; str[i].p = p; if (!left(str[i].len)) return 9; p += str[i].len; }
      if (left(1)) { ne = *p++; if (ne > MAX_EX || !left(ne * 9u)) return 9; ex = p; }
    }
    for (int i = 0; i < s; i++) if (scr[i].entry >= codeLen) return 8;
    nDev = d; nImg = m; nScr = s; nStr = ns; nEx = ne; loaded = true;
    return 0;
  }

  void start(Hal& h) {
    memset(var, 0, sizeof var); t0 = h.now();
    for (int i = 0; i < nScr; i++) { th[i].on = false; if (scr[i].evt == EVT_START) launch(i, h.now()); }
  }
  void stop() { for (int i = 0; i < nScr; i++) th[i].on = false; }

  void event(Hal& h, uint8_t evt, uint8_t d, int32_t value) {
    for (int i = 0; i < nScr; i++) {
      if (scr[i].evt != evt || scr[i].dev != d) continue;
      if (evt >= EVT_VOICE && value != scr[i].param) continue;
      if (evt == EVT_LOUD && (value < scr[i].param || th[i].on)) continue;  // 一次拍手只触发一次
      launch(i, h.now());
    }
  }

  /** 每次主循环调用：每段脚本跑到“等待”或循环回头为止，互不阻塞 */
  void step(Hal& h) {
    for (int i = 0; i < nScr; i++) if (th[i].on && (int32_t)(h.now() - th[i].wake) >= 0) run(i, h);
  }
  bool idle() const { for (int i = 0; i < nScr; i++) if (th[i].on) return false; return true; }

 private:
  struct Script { uint8_t evt, dev; int16_t param; uint16_t entry; } scr[MAX_SCR];
  struct Thread { bool on = false; uint16_t pc = 0; uint8_t sp = 0; uint32_t wake = 0; int32_t st[STACK]; } th[MAX_SCR];
  int32_t var[MAX_VAR]; uint8_t nVar = 0, nScr = 0; const uint8_t* code = nullptr; uint16_t codeLen = 0; uint32_t t0 = 0;

  void launch(int i, uint32_t now) { th[i].on = true; th[i].pc = scr[i].entry; th[i].sp = 0; th[i].wake = now; }

  void run(int i, Hal& h) {
    Thread& t = th[i];
    auto need = [&](int n) { return t.pc + n <= codeLen; };
    auto pop = [&]() -> int32_t { return t.sp ? t.st[--t.sp] : 0; };
    auto push = [&](int32_t v) { if (t.sp < STACK) t.st[t.sp++] = v; };
    for (int guard = 0; guard < 2000; guard++) {
      if (!need(1)) { t.on = false; return; }
      uint8_t op = code[t.pc++];
      switch (op) {
        case HALT: t.on = false; return;
        case PUSH8: if (!need(1)) { t.on = false; return; } push((int8_t)code[t.pc++]); break;
        case PUSH32: {
          if (!need(4)) { t.on = false; return; }
          uint32_t v = code[t.pc] | code[t.pc + 1] << 8 | code[t.pc + 2] << 16 | (uint32_t)code[t.pc + 3] << 24;
          t.pc += 4; push((int32_t)v); break;
        }
        case LOADV: case STOREV: {
          if (!need(1)) { t.on = false; return; }
          uint8_t n = code[t.pc++]; if (n >= MAX_VAR) { t.on = false; return; }
          if (op == LOADV) push(var[n]); else var[n] = pop();
          break;
        }
        case ADD: case SUB: case MUL: case DIV: case MOD: case LT: case GT: case EQ: case AND: case OR: {
          uint32_t b = (uint32_t)pop(), a = (uint32_t)pop(); int32_t sa = (int32_t)a, sb = (int32_t)b, r = 0;
          if (op == ADD) r = (int32_t)(a + b); else if (op == SUB) r = (int32_t)(a - b); else if (op == MUL) r = (int32_t)(a * b);
          else if (op == DIV) r = sb == 0 ? 0 : sb == -1 ? (int32_t)(0u - a) : sa / sb;
          else if (op == MOD) r = sb == 0 || sb == -1 ? 0 : sa % sb;
          else if (op == LT) r = sa < sb; else if (op == GT) r = sa > sb; else if (op == EQ) r = sa == sb;
          else if (op == AND) r = sa && sb; else r = sa || sb;
          push(r); break;
        }
        case NOT: push(!pop()); break;
        case RAND: { int32_t hi = pop(), lo = pop(); if (lo > hi) { int32_t x = lo; lo = hi; hi = x; } push(h.random(lo, hi)); break; }
        case JMP: case JZ: {
          if (!need(2)) { t.on = false; return; }
          uint16_t to = code[t.pc] | code[t.pc + 1] << 8; uint16_t from = t.pc; t.pc += 2;
          if (op == JZ && pop()) break;
          t.pc = to;
          if (to < from) { t.wake = h.now(); return; }  // 循环回头：让其他脚本也有机会执行
          break;
        }
        case WAIT: { int32_t ms = pop(); t.wake = h.now() + (ms > 0 ? ms : 0); return; }
        case TIMER: push((int32_t)(h.now() - t0)); break;
        case TIMER0: t0 = h.now(); break;
        case DEV: {
          if (!need(2)) { t.on = false; return; }
          uint8_t d = code[t.pc++], fn = code[t.pc++];
          if (d >= nDev && d != SYS) { t.on = false; return; }
          int32_t a[6] = {0, 0, 0, 0, 0, 0}; int n = argcOf(fn);
          for (int k = n - 1; k >= 0; k--) a[k] = pop();
          if (isRead(fn)) { push(h.read(d, fn, a)); break; }
          uint32_t w = h.act(d, fn, a);
          if (w) { t.wake = h.now() + w; return; }
          break;
        }
        default: t.on = false; return;
      }
    }
    t.wake = h.now();
  }
};
}  // namespace mm
`,j=`/*
 * 作品架：板子里留 5 个位置，每个位置放一个作品和它的名字。
 * 这里只管“放在哪、有没有、下一个是谁”，真正读写 Flash 由 main.cpp 提供，方便在电脑上测试。
 * 一个位置 36KB：前 32KB 放作品，后 4KB 放名字。第 1 个位置就是 2.0 版存作品的地方，升级后原来的作品还在。
 */
#pragma once
#include <stdint.h>
#include <string.h>
namespace mm {
struct Flash {
  virtual ~Flash() {}
  virtual bool read(uint32_t at, void* to, size_t n) = 0;
  virtual bool write(uint32_t at, const void* from, size_t n) = 0;
  virtual bool erase(uint32_t at, size_t n) = 0;  // 按 4KB 擦除
};
class Slots {
 public:
  static const int N = 5; static const size_t NAME = 48, ROOM = 0x8000;
  explicit Slots(Flash& flash) : f(flash) {}
  /** 位置 i 里作品的长度；0 表示空着 */
  size_t size(int i) const { uint8_t h[6]; if (i < 0 || i >= N || !f.read(at(i), h, 6) || memcmp(h, "MMP2", 4)) return 0; size_t n = h[4] | h[5] << 8; return n >= 12 && n <= ROOM ? n : 0; }
  uint16_t crc(int i) const { size_t n = size(i); uint8_t b[2]; return n && f.read(at(i) + n - 2, b, 2) ? b[0] | b[1] << 8 : 0; }
  /** 取出作品，返回长度；放不下或空着返回 0 */
  size_t load(int i, uint8_t* to, size_t room) const { size_t n = size(i); return n && n <= room && f.read(at(i), to, n) ? n : 0; }
  /** 取出名字，没有时是空字；to 至少 NAME + 1 字节 */
  void name(int i, char* to) const { uint8_t h[5]; to[0] = 0; if (!size(i) || !f.read(at(i) + ROOM, h, 5) || memcmp(h, "MMN1", 4) || h[4] > NAME) return; if (f.read(at(i) + ROOM + 8, to, NAME)) to[h[4]] = 0; else to[0] = 0; }
  /** 取出接了哪些元件（每个 8 字节），返回个数；网页用它判断接线是不是一样 */
  int devices(int i, uint8_t* to, int room) const { uint8_t n = 0; if (!size(i) || !f.read(at(i) + 6, &n, 1) || n > room || n * 8u + 7 > size(i)) return 0; return f.read(at(i) + 7, to, n * 8u) ? n : 0; }
  /** 存进位置 i。开头 16 字节最后才写：中途断电时，这个位置会被当成空的，不会读到半个作品 */
  bool save(int i, const uint8_t* p, size_t n, const char* title) {
    if (i < 0 || i >= N || n < 16 || n > ROOM || !f.erase(at(i), ROOM + 0x1000)) return false;
    uint8_t m[8 + NAME]; memset(m, 0, sizeof m); memcpy(m, "MMN1", 4); size_t k = strlen(title); if (k > NAME) k = 0; m[4] = (uint8_t)k; memcpy(m + 8, title, k);
    return f.write(at(i) + ROOM, m, sizeof m) && (n == 16 || f.write(at(i) + 16, p + 16, n - 16)) && f.write(at(i), p, 16);
  }
  bool clear(int i) { return i >= 0 && i < N && f.erase(at(i), 0x1000) && f.erase(at(i) + ROOM, 0x1000); }
  /** 后面第一个有作品的位置，转一圈；别处都空着时返回自己 */
  int next(int i) const { for (int k = 1; k < N; k++) if (size((i + k) % N)) return (i + k) % N; return i; }
 private:
  Flash& f;
  static uint32_t at(int i) { return (uint32_t)i * (ROOM + 0x1000); }
};
}  // namespace mm
`,z=`/*
 * 表情：5 种风格，每种 6 个表情（0 开心 1 难过 2 惊讶 3 睡觉 4 生气 5 眨眼）。
 * 全部用点、方块、圆和弧线当场画出来，没有图片。u 是屏幕高的十六分之一，所以 0.96 寸和 1.54 寸都合适。
 * 网页里的 kids/src/core/faces.js 是同一套画法，tests/faces.test.mjs 会逐点对照。只用整数，两边才会完全一样。
 */
#pragma once
#include <stdint.h>
namespace mm {
static const int LOOKS = 5;
/** 彩屏上每种风格的颜色：画的颜色、背景颜色（16 位色） */
static const uint16_t LOOK_COLOR[LOOKS][2] = {{0x07FF, 0x0864}, {0x4DFF, 0x0000}, {0xFD8C, 0x1862}, {0x57EA, 0x0120}, {0xC4BF, 0x1006}};
template <class S> class Face {
 public:
  explicit Face(S& screen) : s(screen), cx(screen.w / 2), cy(screen.h / 2), u(screen.h / 16), t(screen.h / 48 + 1) {}
  void draw(int look, int id) { switch (look) { case 1: robot(id); break; case 2: cat(id); break; case 3: pixel(id); break; case 4: monster(id); break; default: round(id); } }
 private:
  S& s; const int cx, cy, u, t;
  // ---------- 小工具 ----------
  /** 圆角方块 */
  void box(int x, int y, int w, int h, int r, bool on) { s.rect(x + r, y, w - 2 * r, h, on); s.rect(x, y + r, w, h - 2 * r, on); for (int i = 0; i < 4; i++) s.disc(i & 1 ? x + w - 1 - r : x + r, i & 2 ? y + h - 1 - r : y + r, r, on); }
  /** 弧线：half 是半宽；rise 大于 0 中间往下，像笑；小于 0 中间往上 */
  void arc(int x, int y, int half, int rise) { for (int i = -half; i <= half; i++) s.rect(x + i - t / 2, y + rise * (half * half - i * i) / (half * half), t, t, true); }
  void line(int x0, int y0, int x1, int y1) { int dx = x1 - x0, dy = y1 - y0, a = dx < 0 ? -dx : dx, b = dy < 0 ? -dy : dy, n = a > b ? a : b; for (int i = 0; i <= n; i++) s.rect(x0 + dx * i / n, y0 + dy * i / n, t, t, true); }
  /** 三角形：从尖到底一行行变宽；down 表示尖朝下 */
  void tri(int x, int y, int half, int h, bool down, bool on) { for (int j = 0; j < h; j++) { int k = half * (down ? h - 1 - j : j) / h; s.rect(x - k, y + j, 2 * k + 1, 1, on); } }
  /** 眼皮：从上往下盖住一块，左边盖 a、右边盖 b */
  void lid(int x, int y, int w, int a, int b) { for (int i = 0; i < w; i++) s.rect(x + i, y, 1, a + (b - a) * i / w, false); }
  void tear(int x, int y) { tri(x, y, u / 2 + 1, u, false, true); s.disc(x, y + u, u / 2, true); }
  // ---------- 0 圆眼睛 ----------
  void round(int id) {
    int ey = cy - u * 2, ex = u * 5;
    for (int k = -1; k <= 1; k += 2) {
      int x = cx + k * ex;
      if (id == 3 || (id == 5 && k > 0)) s.rect(x - u * 2, ey, u * 4, u / 2 + 1, true);
      else { s.disc(x, ey, id == 2 ? u * 2 + u / 2 : u * 2, true); s.disc(x + u / 2, ey - u / 2, u / 2 + 1, false); }
      if (id == 4) for (int i = -u * 2; i <= u * 2; i++) s.rect(x + i, ey - u * 3 + (k > 0 ? -i : i) / 2, 2, 2, true);
    }
    int my = cy + u * 3;
    if (id == 2) { s.disc(cx, my + u, u * 2, true); s.disc(cx, my + u, u, false); }
    else for (int i = -u * 4; i <= u * 4; i++) { int c = (u * 4) * (u * 4) - i * i; int dy = c / (u * 8); if (id == 3) dy = 0; s.rect(cx + i, id == 1 || id == 4 ? my + u * 2 - dy : my + dy, 2, 2, true); }
  }
  // ---------- 1 机器人：两块发光的眼睛，没有嘴 ----------
  void robot(int id) {
    for (int k = -1; k <= 1; k += 2) {
      int x = cx + k * (u * 9 / 2), w = id == 2 ? u * 6 : u * 5, h = id == 2 ? u * 9 : u * 7, l = x - w / 2, y = cy - h / 2;
      if (id == 3 || (id == 5 && k > 0)) { box(l, id == 3 ? cy + u * 2 : cy, w, u + 1, u / 3, true); continue; }
      box(l, y, w, h, u + u / 2, true);
      if (id == 0) s.disc(x, cy + u * 5, u * 4, false);
      if (id == 1) lid(l, y, w, k < 0 ? u * 4 : 0, k < 0 ? 0 : u * 4);
      if (id == 4) lid(l, y, w, k < 0 ? 0 : u * 4, k < 0 ? u * 4 : 0);
    }
  }
  // ---------- 2 小猫 ----------
  void cat(int id) {
    int ey = cy - u;
    for (int k = -1; k <= 1; k += 2) {
      int x = cx + k * u * 6; tri(x, cy - u * 8, u * 2, u * 4, false, true); tri(x, cy - u * 8 + u * 2, u, u * 2, false, false);
      line(cx + k * u * 5, cy + u * 2, cx + k * u * 8, cy + u + u / 2); line(cx + k * u * 5, cy + u * 3, cx + k * u * 8, cy + u * 3 + u / 2);
      x = cx + k * (u * 7 / 2);
      if (id == 0 || (id == 5 && k > 0)) arc(x, ey + u, u * 2, -u * 2);
      else if (id == 3) arc(x, ey, u * 2, u);
      else {
        int r = id == 2 ? u * 2 + u / 2 : u * 2, q = id == 2 ? u : u / 2 + 1; s.disc(x, ey, r, true); s.rect(x - q / 2, ey - r + u / 2, q, r * 2 - u, false);
        if (id == 1) lid(x - r, ey - r, r * 2 + 1, k < 0 ? u * 2 : 0, k < 0 ? 0 : u * 2);
        if (id == 4) lid(x - r, ey - r, r * 2 + 1, k < 0 ? 0 : u * 3, k < 0 ? u * 3 : 0);
      }
    }
    tri(cx, cy + u * 2, u, u, true, true);
    if (id == 1) { arc(cx, cy + u * 6, u * 2, -u); tear(cx - u * 4, cy + u * 2); }
    else if (id == 2) { s.disc(cx, cy + u * 5, u + u / 2, true); s.disc(cx, cy + u * 5, u / 2, false); }
    else if (id == 4) { arc(cx, cy + u * 5, u * 3, -u); tri(cx - u * 2, cy + u * 5, u / 2 + 1, u + u / 2, true, true); tri(cx + u * 2, cy + u * 5, u / 2 + 1, u + u / 2, true, true); }
    else for (int k = -1; k <= 1; k += 2) arc(cx + k * (u * 3 / 2), cy + u * 3 + u / 2, u * 3 / 2, u);
    if (id == 3) { line(cx - u, cy - u * 7, cx + u, cy - u * 7); line(cx + u, cy - u * 7, cx - u, cy - u * 5); line(cx - u, cy - u * 5, cx + u, cy - u * 5); }
  }
  // ---------- 3 像素：16×8 的大格子，像老游戏机 ----------
  void pixel(int id) {
    static const uint16_t G[6][8] = {
    {0x0000, 0x1818, 0x2424, 0x0000, 0x0810, 0x0420, 0x03C0, 0x0000},
    {0x0000, 0x381C, 0x381C, 0x2000, 0x23C0, 0x0420, 0x0810, 0x0000},
    {0x3C3C, 0x2424, 0x2424, 0x3C3C, 0x03C0, 0x0240, 0x03C0, 0x0000},
    {0x0000, 0x0000, 0x3C3C, 0x0000, 0x0000, 0x03C0, 0x0000, 0x0000},
    {0x2004, 0x381C, 0x1C38, 0x1818, 0x0000, 0x1FF8, 0x15A8, 0x0000},
    {0x0000, 0x3800, 0x383C, 0x3800, 0x0810, 0x0420, 0x03C0, 0x0000}};
    const int k = s.w / 16, gap = s.h > 64 ? 3 : 0, x0 = (s.w - k * 16) / 2, y0 = (s.h - k * (8 + gap)) / 2;
    for (int r = 0; r < 8; r++) for (int c = 0; c < 16; c++) if (G[id < 0 || id > 5 ? 0 : id][r] >> (15 - c) & 1) s.rect(x0 + c * k, y0 + (r < 4 ? r : r + gap) * k, k - 1, k - 1, true);
  }
  // ---------- 4 独眼怪 ----------
  void monster(int id) {
    int ey = cy - u * 2, r = u * 5; for (int k = -1; k <= 1; k += 2) { line(cx + k * u * 5, cy - u * 6, cx + k * u * 7, cy - u * 7 - u / 2); line(cx + k * u * 7, cy - u * 7 - u / 2, cx + k * u * 6, cy - u * 4); }
    if (id == 3 || id == 5) { arc(cx, id == 3 ? ey : ey + u, r, id == 3 ? u * 2 : -u * 2); if (id == 3) for (int k = -1; k <= 1; k++) line(cx + k * u * 3, ey + (k ? u + u / 2 : u * 2), cx + k * u * 4, ey + u * 3 + u / 2); }
    else {
      int iy = id == 1 ? ey + u * 2 : ey, ir = id == 2 ? u + u / 2 : u * 2 + u / 2; s.disc(cx, ey, r, true); s.disc(cx, iy, ir, false); s.disc(cx + ir / 2, iy - ir / 2, ir / 3, true);
      if (id == 1) s.rect(cx - r, ey - r, r * 2 + 1, u * 4, false);
      if (id == 1) s.rect(cx - r, ey - u, r * 2 + 1, t, true);
      if (id == 4) { lid(cx - r, ey - r, r, 0, u * 4); lid(cx, ey - r, r + 1, u * 4, 0); }
    }
    int my = cy + u * 5;
    if (id == 1) { arc(cx, my + u * 2, u * 3, -u); tear(cx + u * 6, cy + u); }
    else if (id == 2) { s.disc(cx, my + u, u + u / 2, true); s.disc(cx, my + u, u / 2, false); }
    else if (id == 3) s.rect(cx - u * 2, my + u, u * 4, t, true);
    else if (id == 4) { s.rect(cx - u * 4, my, u * 8 + 1, u * 2, true); for (int k = -3; k <= 3; k += 2) tri(cx + k * u, my + u / 2, u / 2 + 1, u + u / 2, false, false); }
    else { arc(cx, my, u * 4, u * 2); tri(cx - u * 2, my + u + u / 2, u / 2 + 1, u + u / 4, true, true); tri(cx + u * 2, my + u + u / 2, u / 2 + 1, u + u / 4, true, true); }
  }
};
}  // namespace mm
`,G=`/*
 * 动作引擎：把“转到、摆姿势、走几步”变成每一刻的舵机角度。板子和网页共用。
 * 约定：90 度是中间；四条腿大于 90 都表示往前伸。右边两条腿的舵机装反了方向，由这里换算。
 * 通道 0 左前  1 右前  2 左后  3 右后，其余通道不做左右换算。
 */
#pragma once
#include <stdint.h>
#include "base.h"
namespace mm {
class Motion {
 public:
  static const int N = 16;
  int stride = 28, period = 900, bias = 0; bool ease = true; int trim[N];
  Motion() { reset(); }
  void reset() { for (int i = 0; i < N; i++) { from[i] = to[i] = cur[i] = 90 * 64; dur[i] = 0; t0[i] = 0; trim[i] = 0; used[i] = false; } stride = 28; period = 900; bias = 0; ease = true; left = 0; }
  void move(int ch, int deg, uint32_t ms, uint32_t now) { if (ch < 0 || ch >= N) return; left = 0; go(ch, deg, ms, now); }
  void pose4(const int32_t* a, uint32_t ms, uint32_t now) { left = 0; for (int i = 0; i < 4; i++) go(i, a[i], ms, now); }
  /** 0 站 1 坐 2 趴 3 伸懒腰 4 举手 5 作揖 */
  void pose(int id, uint32_t ms, uint32_t now) { static const int32_t P[6][4] = {{90, 90, 90, 90}, {90, 90, 145, 145}, {160, 160, 20, 20}, {150, 150, 90, 90}, {90, 165, 130, 130}, {165, 165, 140, 140}}; pose4(P[clampi(id, 0, 5)], ms, now); }
  /** 0 前进 1 后退 2 左转 3 右转；返回总时间 */
  uint32_t walk(int dir, int steps, uint32_t now) { steps = clampi(steps, 0, 50); wdir = clampi(dir, 0, 3); left = steps * 8; next = now; wper = clampi(period, 300, 3000); return (uint32_t)steps * wper; }
  void stop() { left = 0; for (int i = 0; i < N; i++) { from[i] = to[i] = cur[i]; dur[i] = 0; } }
  void tick(uint32_t now) {
    while (left > 0 && (int32_t)(now - next) >= 0) {
      static const int8_t K[8][2] = {{0, 1}, {1, -1}, {0, 0}, {1, 0}, {1, 1}, {0, -1}, {1, 0}, {0, 0}};  // 哪一组（对角的两条腿）摆到哪里
      int k = 8 - ((left - 1) % 8) - 1; int grp = K[k][0], dirn = K[k][1]; uint32_t ms = wper / 8;
      for (int i = 0; i < 4; i++) { int g = i == 0 || i == 3 ? 0 : 1; if (g != grp) continue; bool isLeft = i == 0 || i == 2; int s = wdir == 1 ? -1 : wdir == 2 && isLeft ? -1 : wdir == 3 && !isLeft ? -1 : 1; int st = stride + (isLeft ? bias : -bias); go(i, 90 + s * dirn * clampi(st, 0, 60), ms, next); }
      next += ms; left--;
    }
    for (int i = 0; i < N; i++) { if (!dur[i]) continue; uint32_t e = now - t0[i]; if ((int32_t)e < 0) e = 0; if (e >= dur[i]) { cur[i] = to[i]; dur[i] = 0; continue; } int32_t p = (int32_t)(e * 256 / dur[i]); if (ease) p = p * p / 256 * (768 - 2 * p) / 256; cur[i] = from[i] + (to[i] - from[i]) * p / 256; }
  }
  int angle(int ch) const { return (cur[ch] + 32) / 64; }
  bool active(int ch) const { return used[ch]; }
  /** 舵机实际要转到的角度 ×64：加上中位修正，右边两条腿方向相反 */
  int32_t raw(int ch) const { int32_t c = cur[ch] - 90 * 64; if (ch == 1 || ch == 3) c = -c; return clampi(c + (90 + trim[ch]) * 64, 0, 180 * 64); }
 private:
  int32_t from[N], to[N], cur[N]; uint32_t t0[N], dur[N]; bool used[N]; int left = 0, wdir = 0, wper = 900; uint32_t next = 0;
  void go(int ch, int deg, uint32_t ms, uint32_t now) { used[ch] = true; from[ch] = cur[ch]; to[ch] = clampi(deg, 0, 180) * 64; t0[ch] = now; dur[ch] = ms > 10000 ? 10000 : ms; if (!ms) cur[ch] = to[ch]; }
};
}  // namespace mm
`,H=`/*
 * 三种学习，全部在板子上完成，网页用同一份代码。
 *  Knn   看例子学：和见过的例子比，像谁就是谁
 *  Rl    试错学：Q 学习。一张 25 行 4 列的打分表，前进得分，越试越准
 *  Habit 记习惯：几种反应里，被夸得多的以后多选
 *  Tune  微调步态：在最好走法附近小改，得分更高就换掉
 */
#pragma once
#include <stdint.h>
#include "base.h"
namespace mm {
static const int NFEAT = 8;
/** 从 1 秒加速度（每秒 50 次，单位毫重力）算出 8 个特征 */
class Gesture {
 public:
  static const int LEN = 50; int n = 0;
  void clear() { n = 0; at = 0; }
  void add(int x, int y, int z) { a[at][0] = (int16_t)clampi(x, -8000, 8000); a[at][1] = (int16_t)clampi(y, -8000, 8000); a[at][2] = (int16_t)clampi(z, -8000, 8000); at = (at + 1) % LEN; if (n < LEN) n++; }
  /** 返回动静大小；特征写入 f，每个 0~127 */
  int feature(uint8_t* f) const {
    if (n < LEN) { for (int i = 0; i < NFEAT; i++) f[i] = 0; return 0; }
    int32_t mean[3] = {0, 0, 0}; for (int i = 0; i < LEN; i++) for (int k = 0; k < 3; k++) mean[k] += a[i][k]; for (int k = 0; k < 3; k++) mean[k] /= LEN;
    uint32_t var[3] = {0, 0, 0}; int peak = 0, cross = 0, busy = 0, bigs = 0; int last = 0;
    for (int j = 0; j < LEN; j++) {
      int i = (at + j) % LEN; int32_t s = 0; int dom = 0, dv = 0; for (int k = 0; k < 3; k++) { int32_t d = a[i][k] - mean[k]; var[k] += (uint32_t)((d / 4) * (d / 4)); s += (d / 4) * (d / 4); if ((d < 0 ? -d : d) > dv) { dv = d < 0 ? -d : d; dom = d < 0 ? -1 : 1; } }
      int m = isqrt32((uint32_t)s) * 4; if (m > peak) peak = m; if (m > 180) busy++; if (m > 700) bigs++; if (m > 150 && dom != last) { if (last) cross++; last = dom; }
    }
    int sd[3], e = 0; for (int k = 0; k < 3; k++) { sd[k] = isqrt32(var[k] / LEN) * 4; e += sd[k]; }
    int32_t v[NFEAT] = {sd[0] / 8, sd[1] / 8, sd[2] / 8, peak / 24, cross * 5, busy * 5 / 2, bigs * 6, 64 + mean[2] / 20}; for (int i = 0; i < NFEAT; i++) f[i] = (uint8_t)clampi(v[i], 0, 127); return e;
  }
 private:
  int16_t a[LEN][3]; int at = 0;
};
/** 返回 1 起的类别；0 表示都不像。skip：考试时跳过自己。dist：最近的距离 */
inline int knn(const uint8_t* m, int count, const uint8_t* f, int skip = -1, int32_t* dist = nullptr) {  // m 每条 9 字节：类别 + 8 个特征
  int32_t bd[3] = {1 << 30, 1 << 30, 1 << 30}; int bl[3] = {0, 0, 0};
  for (int i = 0; i < count; i++) { if (i == skip) continue; int32_t d = 0; for (int k = 0; k < NFEAT; k++) { int x = (int)m[i * 9 + 1 + k] - f[k]; d += x * x; } int l = m[i * 9]; for (int j = 0; j < 3; j++) if (d < bd[j]) { int32_t q = bd[j]; int w = bl[j]; bd[j] = d; bl[j] = l; d = q; l = w; } }
  if (dist) *dist = bd[0]; if (bd[0] > 5200) return 0; return bl[1] == bl[2] && bl[1] ? bl[1] : bl[0];
}
class Rl {
 public:
  static const int S = 5, NS = 25, NA = 4; int16_t q[NS][NA]; int32_t steps = 0, total = 0; int arm = 2, hand = 2, action = -1, prev = 0, sign = 1; Rng rng;
  Rl() { forget(); }
  void forget() { for (auto& r : q) for (auto& v : r) v = 0; steps = total = 0; arm = hand = 2; action = -1; prev = arm * S + hand; }
  bool can(int s, int a) const { int x = s / S, y = s % S; return a == 0 ? x < S - 1 : a == 1 ? x > 0 : a == 2 ? y < S - 1 : y > 0; }
  int best(int s) const { int b = -1; for (int a = 0; a < NA; a++) if (can(s, a) && (b < 0 || q[s][a] > q[s][b])) b = a; return b; }
  /** 选一个动作并记下；eps 是好奇心百分比 */
  int choose(int eps) { int s = arm * S + hand, a; if (rng.range(1, 100) <= eps) do a = rng.range(0, NA - 1); while (!can(s, a)); else a = best(s); prev = s; action = a; if (a == 0) arm++; else if (a == 1) arm--; else if (a == 2) hand++; else hand--; return a; }
  /** mm：刚才那一步前进了多少毫米 */
  void learn(int mm) { if (action < 0) return; int s = arm * S + hand; int32_t r = clampi(mm * sign, -60, 60) * 64 - 40, t = r + (int32_t)q[s][best(s)] * 230 / 256; int32_t v = q[prev][action]; v += (t - v) * 3 / 10; q[prev][action] = (int16_t)clampi(v, -32000, 32000); steps++; total += mm; action = -1; }
  int armDeg() const { return 50 + arm * 20; } int handDeg() const { return 30 + hand * 30; }
};
class Habit {
 public:
  int16_t v[6]; int last = 0; Rng rng; Habit() { forget(); }
  void forget() { for (auto& x : v) x = 0; last = 0; }
  int pick(int n, int eps) { n = clampi(n, 1, 6); if (rng.range(1, 100) <= eps) last = rng.range(0, n - 1); else { last = 0; int ties = 1; for (int i = 1; i < n; i++) { if (v[i] > v[last]) { last = i; ties = 1; } else if (v[i] == v[last] && rng.range(0, ties++) == 0) last = i; } } return last + 1; }
  void score(int s) { v[last] = (int16_t)(v[last] + (clampi(s, -100, 100) * 64 - v[last]) / 4); }
};
class Tune {
 public:
  int best[3] = {28, 900, 0}, cand[3] = {28, 900, 0}; int32_t top = -1000000; int tries = 0; Rng rng;
  void forget() { best[0] = 28; best[1] = 900; best[2] = 0; top = -1000000; tries = 0; for (int i = 0; i < 3; i++) cand[i] = best[i]; }
  void next() { cand[0] = clampi(best[0] + (tries ? rng.range(-8, 8) : 0), 10, 50); cand[1] = clampi(best[1] + (tries ? rng.range(-200, 200) : 0), 400, 1600); cand[2] = clampi(best[2] + (tries ? rng.range(-4, 4) : 0), -14, 14); tries++; }
  bool score(int32_t s) { if (s <= top) { top -= top > 0 ? top / 40 : 0; return false; } top = s; for (int i = 0; i < 3; i++) best[i] = cand[i]; return true; }
};
}  // namespace mm
`,U=`/* 联网：WiFi、对时、天气、小智 MCP 接入点。密码和接入点只存在板子里，不进作品，也不会打印出来 */
#pragma once
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <atomic>
#include <time.h>
#include "mcp.h"
extern const uint8_t caBundle[] asm("_binary_x509_crt_bundle_start");
class Net {
 public:
  std::atomic<bool> busy{false}, mcpOk{false}; std::atomic<int> temp{0}, hum{0}, rain{0}, wxOk{0}; char why[48] = "";
  bool saved() { return ssid.length() || load(); }
  bool up() { return started && WiFi.status() == WL_CONNECTED; }
  bool clockOk() { return time(nullptr) > 1700000000; }
  void saveWifi(const char* s, const char* p) { Preferences f; f.begin("mmnet", false); f.putString("s", s); f.putString("p", p); f.end(); ssid = s; pass = p; if (started) { WiFi.disconnect(); WiFi.begin(ssid.c_str(), pass.c_str()); } }
  void saveMcp(const char* u) { Preferences f; f.begin("mmnet", false); f.putString("m", u); f.end(); url = u; }
  void forget() { Preferences f; f.begin("mmnet", false); f.clear(); f.end(); ssid = pass = url = ""; if (started) WiFi.disconnect(); }
  bool hasMcp() { load(); return url.length() > 0; }
  /** 开始连接；没有存过密码时直接返回，不打开无线 */
  bool begin() { if (!saved()) return false; if (!started) { started = true; WiFi.persistent(false); WiFi.mode(WIFI_STA); WiFi.setAutoReconnect(true); WiFi.begin(ssid.c_str(), pass.c_str()); configTzTime("CST-8", "ntp.aliyun.com", "ntp.tencent.com", "cn.pool.ntp.org"); } return true; }
  void connect() { if (up() || busy) return; if (!begin()) { strcpy(why, "wifi"); return; } busy = true; if (xTaskCreate([](void* a) { Net* n = (Net*)a; for (int i = 0; i < 150 && !n->up(); i++) delay(100); for (int i = 0; i < 50 && n->up() && !n->clockOk(); i++) delay(100); n->busy = false; vTaskDelete(nullptr); }, "wifi", 3072, this, 1, nullptr) != pdPASS) busy = false; }
  void weather(int la, int lo, int code) { if (busy) return; if (!up()) { wxOk = 0; return; } lat = la; lon = lo; city = code; busy = true; if (xTaskCreate([](void* a) { Net* n = (Net*)a; n->fetch(); n->busy = false; vTaskDelete(nullptr); }, "wx", 10240, this, 1, nullptr) != pdPASS) busy = false; }
  void stopMcp() { want = false; }
  void startMcp(const std::vector<std::string>& w) { if (w.empty() || !hasMcp() || !begin()) return; if (task) { want = false; for (int i = 0; i < 60 && task; i++) delay(50); } if (task) return; words = w; want = true; if (xTaskCreate([](void* a) { Net* n = (Net*)a; n->serve(); n->task = nullptr; n->mcpOk = false; vTaskDelete(nullptr); }, "mcp", 10240, this, 1, &task) != pdPASS) task = nullptr; }
  /** 取出小智要求执行的口令，没有时返回 -1 */
  int called() { int v = -1; portENTER_CRITICAL(&mux); if (nq) { v = queue[0]; for (int i = 1; i < nq; i++) queue[i - 1] = queue[i]; nq--; } portEXIT_CRITICAL(&mux); return v; }
  std::atomic<bool> running{false};
 private:
  String ssid, pass, url; bool started = false, loaded = false; int lat = 0, lon = 0, city = 0; std::vector<std::string> words; volatile bool want = false; TaskHandle_t task = nullptr; portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED; int queue[8], nq = 0;
  bool load() { if (!loaded) { loaded = true; Preferences f; if (f.begin("mmnet", true)) { ssid = f.getString("s", ""); pass = f.getString("p", ""); url = f.getString("m", ""); f.end(); } } return ssid.length() > 0; }
  bool push(int i) { bool ok = false; if (!running) return false; portENTER_CRITICAL(&mux); if (nq < 8) { queue[nq++] = i; ok = true; } portEXIT_CRITICAL(&mux); return ok; }
  void fetch() {
    wxOk = 0; { WiFiClientSecure c; c.setCACertBundle(caBundle); c.setHandshakeTimeout(8); HTTPClient h; h.setConnectTimeout(5000); h.setTimeout(6000); char u[200]; snprintf(u, sizeof u, "https://api.open-meteo.com/v1/forecast?latitude=%d.%02d&longitude=%d.%02d&current=temperature_2m,relative_humidity_2m,weather_code", lat / 100, lat % 100, lon / 100, lon % 100);
      if (h.begin(c, u) && h.GET() == 200) { String s = h.getString(); cJSON* j = cJSON_Parse(s.c_str()); cJSON* q = cJSON_GetObjectItem(j, "current"); cJSON *t = cJSON_GetObjectItem(q, "temperature_2m"), *m = cJSON_GetObjectItem(q, "relative_humidity_2m"), *w = cJSON_GetObjectItem(q, "weather_code"); if (cJSON_IsNumber(t)) { temp = (int)lround(t->valuedouble); hum = cJSON_IsNumber(m) ? m->valueint : 0; rain = cJSON_IsNumber(w) && w->valueint >= 51; wxOk = 1; } cJSON_Delete(j); } h.end(); }
    if (wxOk || !city) return; WiFiClient c; HTTPClient h; h.setConnectTimeout(5000); h.setTimeout(6000); char u[90]; snprintf(u, sizeof u, "http://t.weather.itboy.net/api/weather/city/%d", city);  // 备用：国内线路
    if (h.begin(c, u) && h.GET() == 200) { String s = h.getString(); cJSON* j = cJSON_Parse(s.c_str()); cJSON* q = cJSON_GetObjectItem(j, "data"); cJSON *t = cJSON_GetObjectItem(q, "wendu"), *m = cJSON_GetObjectItem(q, "shidu"), *f = cJSON_GetObjectItem(cJSON_GetArrayItem(cJSON_GetObjectItem(q, "forecast"), 0), "type"); if (cJSON_IsString(t)) { temp = atoi(t->valuestring); hum = cJSON_IsString(m) ? atoi(m->valuestring) : 0; rain = cJSON_IsString(f) && (strstr(f->valuestring, "雨") || strstr(f->valuestring, "雪")); wxOk = 1; } cJSON_Delete(j); } h.end();
  }
  static bool all(WiFiClientSecure& c, uint8_t* p, size_t n, uint32_t ms) { uint32_t t = millis(); while (n) { int k = c.available() ? c.read(p, n) : 0; if (k > 0) { p += k; n -= k; t = millis(); } else { if (!c.connected() || millis() - t > ms) return false; delay(5); } } return true; }
  static bool sendFrame(WiFiClientSecure& c, uint8_t op, const char* d, size_t n) { std::string b; b.reserve(n + 14); b += (char)(0x80 | op); if (n < 126) b += (char)(0x80 | n); else if (n < 65536) { b += (char)(0x80 | 126); b += (char)(n >> 8); b += (char)n; } else return false; uint32_t k = esp_random(); uint8_t m[4]; memcpy(m, &k, 4); b.append((char*)m, 4); for (size_t i = 0; i < n; i++) b += (char)(d[i] ^ m[i & 3]); return c.write((const uint8_t*)b.data(), b.size()) == b.size(); }
  void serve() {
    int back = 1000; while (want) {
      if (!up() || !clockOk()) { delay(300); continue; }  // 校验证书需要正确的时间
      if (url.startsWith("wss://")) { WiFiClientSecure c; c.setCACertBundle(caBundle); c.setHandshakeTimeout(12); String r = url.substring(6); int s = r.indexOf('/'); String host = s < 0 ? r : r.substring(0, s), path = s < 0 ? "/" : r.substring(s); int port = 443, p = host.indexOf(':'); String hh = host; if (p > 0) { port = host.substring(p + 1).toInt(); hh = host.substring(0, p); } if (c.connect(hh.c_str(), port) && talk(c, host, path)) back = 1000; mcpOk = false; c.stop(); }
      for (int i = 0; i < back / 100 && want; i++) delay(100); back = back < 60000 ? back * 2 : 60000;
    }
  }
  bool talk(WiFiClientSecure& c, const String& host, const String& path) {
    c.print("GET " + path + " HTTP/1.1\\r\\nHost: " + host + "\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: bXktbWFrZXIta2lkcy0wMQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"); c.setTimeout(8); String l = c.readStringUntil('\\n'); if (l.indexOf(" 101") < 0) { strcpy(why, "mcp"); return false; } while (c.connected()) { l = c.readStringUntil('\\n'); if (l.length() < 2) break; }
    mcpOk = true; uint32_t ping = millis(), seen = millis(); std::string msg;
    while (want && c.connected()) {
      if (!c.available()) { if (millis() - ping > 25000) { ping = millis(); if (!sendFrame(c, 9, "", 0)) break; } if (millis() - seen > 90000) break; delay(15); continue; }
      uint8_t h[2]; if (!all(c, h, 2, 4000)) break; seen = millis(); uint32_t n = h[1] & 127; if (n == 126) { uint8_t e[2]; if (!all(c, e, 2, 4000)) break; n = e[0] << 8 | e[1]; } else if (n == 127) break; uint8_t mk[4] = {0, 0, 0, 0}; if ((h[1] & 128) && !all(c, mk, 4, 4000)) break;
      if (n + msg.size() > 12000) break; size_t at = msg.size(); int op = h[0] & 15; std::string ctl; std::string& to = op >= 8 ? ctl : msg; if (op >= 8) at = 0; to.resize(at + n); if (n && !all(c, (uint8_t*)&to[at], n, 8000)) break; for (uint32_t i = 0; i < n; i++) to[at + i] ^= mk[i & 3];
      if (op == 8) break; if (op == 9) { if (!sendFrame(c, 10, ctl.data(), ctl.size())) break; continue; } if (op == 10 || !(h[0] & 128)) continue;
      std::string out = mm::mcpReply(msg.data(), msg.size(), words, [this](int i) { return push(i); }); msg.clear(); if (out.size() && !sendFrame(c, 1, out.data(), out.size())) break;
    } return true;
  }
};
`,V=`/*
 * 让小智能指挥这块板子：板子当 MCP 服务端，把孩子起的每句“口令”登记成一个工具。
 * 报文格式依据 https://github.com/78/mcp-calculator 与 xiaozhi-esp32/docs/mcp-protocol_zh.md（均为 MIT）
 * 这里只处理文字，不碰网络，方便在电脑上测试。
 */
#pragma once
#include <cstdlib>
#include <cstring>
#include <functional>
#include <string>
#include <vector>
#if __has_include(<cJSON.h>)
#include <cJSON.h>
#else
#include "json/cJSON/cJSON.h"
#endif
namespace mm {
/** 返回要发回去的文字；空表示不用回答。run(i)：小智让我们执行第 i 句口令 */
inline std::string mcpReply(const char* text, size_t len, const std::vector<std::string>& words, const std::function<bool(int)>& run) {
  cJSON* q = cJSON_ParseWithLength(text, len); if (!q) return "";
  const cJSON *id = cJSON_GetObjectItem(q, "id"), *m = cJSON_GetObjectItem(q, "method"), *pa = cJSON_GetObjectItem(q, "params");
  if (!cJSON_IsString(m) || !(cJSON_IsNumber(id) || cJSON_IsString(id))) { cJSON_Delete(q); return ""; }  // 通知和回答不用理会
  std::string me = m->valuestring; cJSON *a = cJSON_CreateObject(), *r = nullptr; cJSON_AddStringToObject(a, "jsonrpc", "2.0"); cJSON_AddItemToObject(a, "id", cJSON_Duplicate(id, true));
  auto fail = [&](int code, const char* why) { cJSON* e = cJSON_AddObjectToObject(a, "error"); cJSON_AddNumberToObject(e, "code", code); cJSON_AddStringToObject(e, "message", why); };
  if (me == "initialize") {
    const cJSON* v = cJSON_GetObjectItem(pa, "protocolVersion"); r = cJSON_AddObjectToObject(a, "result"); cJSON_AddStringToObject(r, "protocolVersion", cJSON_IsString(v) ? v->valuestring : "2024-11-05"); cJSON* c = cJSON_AddObjectToObject(r, "capabilities"); cJSON* t = cJSON_AddObjectToObject(c, "tools"); cJSON_AddBoolToObject(t, "listChanged", false); cJSON* s = cJSON_AddObjectToObject(r, "serverInfo"); cJSON_AddStringToObject(s, "name", "my-maker-kids"); cJSON_AddStringToObject(s, "version", "2.0.0");
  } else if (me == "ping") cJSON_AddObjectToObject(a, "result");
  else if (me == "tools/list") {
    r = cJSON_AddObjectToObject(a, "result"); cJSON* l = cJSON_AddArrayToObject(r, "tools");
    for (size_t i = 0; i < words.size(); i++) { cJSON* t = cJSON_CreateObject(); cJSON_AddItemToArray(l, t); cJSON_AddStringToObject(t, "name", ("workshop_" + std::to_string(i + 1)).c_str()); cJSON_AddStringToObject(t, "description", ("孩子自己做的作品会做的动作：“" + words[i] + "”。用户说“" + words[i] + "”或者意思相近的话时，必须调用这个工具，不要只是口头答应。").c_str()); cJSON* s = cJSON_AddObjectToObject(t, "inputSchema"); cJSON_AddStringToObject(s, "type", "object"); cJSON_AddObjectToObject(s, "properties"); }
  } else if (me == "tools/call") {
    const cJSON* n = cJSON_GetObjectItem(pa, "name"); int i = cJSON_IsString(n) && !strncmp(n->valuestring, "workshop_", 9) ? atoi(n->valuestring + 9) - 1 : -1;
    if (i < 0 || i >= (int)words.size()) fail(-32602, "没有这个工具"); else { bool ok = run(i); r = cJSON_AddObjectToObject(a, "result"); cJSON* l = cJSON_AddArrayToObject(r, "content"); cJSON* t = cJSON_CreateObject(); cJSON_AddItemToArray(l, t); cJSON_AddStringToObject(t, "type", "text"); cJSON_AddStringToObject(t, "text", ok ? ("作品已经开始做：" + words[i]).c_str() : "作品没有在运行"); cJSON_AddBoolToObject(r, "isError", !ok); }
  } else fail(-32601, "Method not found");
  char* o = cJSON_PrintUnformatted(a); std::string out = o ? o : ""; cJSON_free(o); cJSON_Delete(a); cJSON_Delete(q); return out;
}
}  // namespace mm
`,J=`/* 共用的小工具：随机数、整数开方、限幅 */
#pragma once
#include <stdint.h>
namespace mm {
struct Rng { uint32_t s = 2463534242u; uint32_t next() { s ^= s << 13; s ^= s >> 17; s ^= s << 5; return s; } int32_t range(int32_t lo, int32_t hi) { return hi <= lo ? lo : lo + (int32_t)(next() % (uint32_t)(hi - lo + 1)); } };
/** 角度 0~255 一圈，结果 -256~256 */
inline int isin(int a) { a &= 255; int s = 1; if (a >= 128) { a -= 128; s = -1; } return s * (a * (128 - a)) / 16; }
inline int isqrt32(uint32_t v) { uint32_t r = 0, b = 1u << 30; while (b > v) b >>= 2; while (b) { if (v >= r + b) { v -= r + b; r = (r >> 1) + b; } else r >>= 1; b >>= 2; } return (int)r; }
inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
}  // namespace mm
`,X=`/*
 * 赛博鱼缸：按用户提供的网页效果（倾斜、触摸互动版）重写，画面坐标沿用 480×480。
 * 每帧先把鱼、水草等算成一张“图形表”，再按横条逐段上色，因此不需要整屏内存：
 *   板子 Tank<240>：一段 24 行，约 47KB，放得进 C3；网页 Tank<480>：同一份代码，分辨率加倍。
 * 不依赖 Arduino 和标准库。firmware-cyberfish 里原来的鱼缸没有改动。
 */
#pragma once
#include <stdint.h>
#include "base.h"
namespace mm {
static const float PI2 = 6.2831853f;
inline float fsin(float x) { x *= 1 / PI2; float f = x + 0.5f; int32_t i = (int32_t)f; if ((float)i > f) i--; x = (x - (float)i) * 2; float y = 4 * x * (1 - (x < 0 ? -x : x)); return 0.225f * (y * (y < 0 ? -y : y) - y) + y; }
inline float fcos(float x) { return fsin(x + PI2 / 4); }
inline float fabsf_(float x) { return x < 0 ? -x : x; }
inline float clf(float v, float a, float b) { return v < a ? a : v > b ? b : v; }
inline float mixf(float a, float b, float t) { return a + (b - a) * t; }
inline float ease(float x) { return x <= 0 ? 0 : x / (1 + x * 0.5f + x * x * 0.08f) > 1 ? 1 : x / (1 + x * 0.5f + x * x * 0.08f); }  // 约等于 1-exp(-x)
inline float fsqrt_(float x) { return x <= 0 ? 0 : __builtin_sqrtf(x); }
inline float ftan(float a) { return fsin(a) / fcos(a); }
inline float fatan(float y, float x) { float r = y / x; return r / (1 + 0.28f * r * r); }  // 只用于小角度

/** 颜色混合：每行先用 24 位色算好，再转成屏幕格式。a 0~256 */
inline void blend(uint32_t& d, uint32_t c, int a) { uint32_t rb = d & 0xFF00FF, g = d & 0xFF00; rb = (rb + (((c & 0xFF00FF) - rb) * (uint32_t)a >> 8)) & 0xFF00FF; g = (g + (((c & 0xFF00) - g) * (uint32_t)a >> 8)) & 0xFF00; d = rb | g; }
/** 转成 16 位色；按位置加一点抖动，暗处不会出现色块 */
inline void pack(uint16_t* o, const uint32_t* r, int n, int y) { static const uint8_t D[4][4] = {{0, 4, 1, 5}, {6, 2, 7, 3}, {1, 5, 0, 4}, {7, 3, 6, 2}}; const uint8_t* d = D[y & 3]; for (int x = 0; x < n; x++) { uint32_t c = r[x]; int k = d[x & 3], R = (int)(c >> 16 & 255) + k, G = (int)(c >> 8 & 255) + (k >> 1), B = (int)(c & 255) + k; if (R > 255) R = 255; if (G > 255) G = 255; if (B > 255) B = 255; o[x] = (uint16_t)((R & 0xF8) << 8 | (G & 0xFC) << 3 | B >> 3); } }
inline void pack(uint32_t* o, const uint32_t* r, int n, int) { for (int x = 0; x < n; x++) o[x] = r[x]; }

struct Species { float bh, top, bot, tailR, tailLen, l0, l1, v0, v1; uint32_t c[3], finA, finB, accent, accent2, iris, glow; uint8_t aA, aB, aG; };

template <int W, class Pix, int SS> class Tank {
 public:
  static const int H = W, ROWS = 24, MAXF = 14, MAXFOOD = 12; static const bool FINE = W > 300;
  bool on = false, hudOn = false; int32_t eaten = 0, hud = 0; int mood = 1, hearts = -1, speed = 100;

  void reset(int theme, uint32_t seed) {
    rng.s = seed ? seed : 1; on = true; hudOn = false; eaten = 0; mood = 1; hearts = -1; speed = 100; th = clampi(theme, 0, 3); nf = nfood = 0; time = 0; target = angle = angV = 0; level = 1; yMid = FULL; draining = refilling = false; lureOn = false; dropAcc = 0;
    for (int i = 0; i < WN; i++) wy[i] = wv[i] = 0; for (auto& r : rip) r.a = 0; for (auto& d : drop) d.a = 0; for (int i = 0; i <= 24; i++) sandS[i] = sand(i * 20.0f); full = area(FULL, 0);
    static const int16_t L[14][3] = {{26, 122, 1}, {64, 98, 1}, {112, 136, 1}, {162, 86, 1}, {316, 92, 1}, {368, 134, 1}, {416, 108, 1}, {454, 128, 1}, {44, 96, 0}, {88, 72, 0}, {144, 68, 0}, {344, 76, 0}, {394, 94, 0}, {438, 74, 0}};
    for (int i = 0; i < 14; i++) { Plant& p = plant[i]; p.x = L[i][0] + R(-4, 4); p.h = L[i][1] + R(-10, 10); p.back = L[i][2]; p.ph = R(0, PI2); p.fr = R(0.85f, 1.35f); p.sw = p.back ? R(8, 13) : R(10, 17); p.n = rng.range(2, 3); }
    for (auto& s : stone) { s.x = R(14, 466); s.y = sand(s.x) + R(6, 40); s.rx = R(5, 12); s.ry = R(3, 6.2f); s.k = rng.range(0, 2); } for (int i = 1; i < 24; i++) for (int j = i; j > 0 && stone[j].y < stone[j - 1].y; j--) { Stone t = stone[j]; stone[j] = stone[j - 1]; stone[j - 1] = t; }
    for (auto& s : speck) { s.x = R(0, 480); s.y = sand(s.x) + R(4, 52); s.r = R(0.7f, 1.8f); s.a = R(26, 66); }
    for (auto& m : mote) { m.x = R(0, 480); m.y = R(54, 410); m.r = R(0.8f, 1.9f); m.vx = R(-5, 6); m.vy = R(-4, -1); m.ph = R(0, PI2); m.a = R(0.12f, 0.38f); }
    wavesAt(); pool(); for (int i = 0; i < 32; i++) { bub[i].on = i < 20; bub[i].temp = false; if (i < 20) { newBubble(bub[i], i); bub[i].y = R(60, bub[i].y); } }
  }
  /** 0~3 指定品种，4 表示各种都来一点 */
  void add(int species, int n) { for (; n > 0 && nf < MAXF; n--) { spawn(fish[nf], species < 0 || species > 3 ? nf % 4 : species, true); nf++; } }
  void tilt(int deg) { target = clf((float)deg, -35, 35); }
  void refill() { if (level < 0.995f) refilling = true; }
  int32_t water() const { return (int32_t)(level * 100 + 0.5f); }
  int32_t left() const { return nfood; }
  int32_t count() const { return nf; }
  void feed(int n) { float x0 = R(120, 360); for (; n > 0 && nfood < MAXFOOD; n--) { Food& f = food[nfood++]; f.x = clf(x0 + R(-70, 70), 20, 460); f.y = surface(f.x) + 3; f.ph = R(0, PI2); inject(f.x, 22); ripple(f.x, f.y, 20, 0.5f, 0); } }
  /** 光点召唤：鱼群围过来，停几秒再散开 */
  void gather() {
    float x = R(150, 330), y = R(170, 300); toWater(x, y); lureOn = true; lureX = x; lureY = y; lureAge = 0; ripple(x, y, 44, 0.68f, 1); inject(x, -18); float spread = depthMax < 110 ? 0.6f : 1;
    for (int i = 0; i < nf; i++) { Fish& f = fish[i]; if (f.wait > 0) { f.wait = 0; f.x = f.dir > 0 ? -f.L * 0.4f : 480 + f.L * 0.4f; } f.mode = GATHER; f.mt = 3.8f + R(0, 2.4f); f.oa = (float)i / (nf ? nf : 1) * PI2 + R(-0.4f, 0.4f); f.orr = R(20, 62) * spread; f.boost = 0.25f; }
  }
  void scatter() {
    lureOn = false; float x = R(170, 310), y = R(170, 290); ripple(x, y, 88, 0.85f, 2); ripple(x, y, 52, 0.7f, 3); inject(x, 75); int k = 0;
    for (int i = 20; i < 32 && k < 6; i++) if (!bub[i].on) { temp(bub[i], x + R(-16, 16), y + R(-12, 12), 48, 86); k++; }
    for (int i = 0; i < nf; i++) {
      Fish& f = fish[i]; if (f.wait > 0) continue; float dx = f.x - x, dy = f.y - y, d = fsqrt_(dx * dx + dy * dy); if (d < 1) { dx = 1; d = 1; } if (d >= 300) continue; float p = clf(1 - d / 320, 0.25f, 1), c = dx / d, s = dy / d;
      f.mode = SCATTER; f.mt = 1.05f + R(0.25f, 0.85f) * p; f.boost = 1.15f + p * 0.65f; f.dir = c >= 0 ? 1 : -1; f.vx += c * (82 + 78 * p); f.vy += s * (64 + 62 * p); f.ty = clf(f.y + s * 85, surface(f.x) + 24, sand(f.x) - 24); f.tc = 4.5f;
    }
  }

  /** 前进 ms 毫秒 */
  void tick(int ms) {
    float dt = clf(ms / 1000.0f, 0.001f, 0.08f), s = dt * clf((float)speed, 0, 300) / 100 * (mood == 0 ? 1.15f : mood == 2 ? 0.55f : 1); time += dt; if (time > PI2 * 1000) time -= PI2 * 1000;
    float was = angle, eq = target * PI2 / 360; for (int i = 0; i < 2; i++) { angV += ((eq - angle) * 24 - angV * 4.2f) * dt * 0.5f; angle = clf(angle + angV * dt * 0.5f, -0.66f, 0.66f); } float rate = (angle - was) / dt, at = fabsf_(target);
    draining = false;
    if (refilling) { level += 0.36f * dt; inject(145, fsin(time * 19) * 32); for (int i = 20; i < 32; i++) if (!bub[i].on) { if (rng.range(0, 9) < 7) temp(bub[i], 145 + R(-12, 12), surface(145) + 6, 38, 68); break; } if (level >= 1) { level = 1; refilling = false; } }
    else {
      // 只有低的一侧水面高过缸口（画面上边）才会流出去；流得多快看高出多少
      int side = angle >= 0 ? 1 : -1; float over = 3 - surface(side > 0 ? 479 : 0);
      if (over > 0 && at >= 4 && level > MINL) {
        draining = true; level -= (0.008f + over * 0.0013f) * dt; if (level < MINL) level = MINL;
        dropAcc += dt * (10 + (over > 50 ? 50 : over) * 0.7f); while (dropAcc >= 1) { dropAcc -= 1; for (auto& d : drop) if (d.a <= 0.03f) { d.slide = rng.range(0, 9) < 6; d.r = R(1.6f, 3.6f); d.a = R(0.6f, 0.95f); if (d.slide) { d.x = 240 + side * R(40, 190); d.vx = side * R(50, 90); d.vy = R(2, 7); d.y = surface(d.x) + d.vy; } else { d.x = 240 + side * R(150, 232); d.y = surface(d.x) - 2; d.vx = side * R(70, 150); d.vy = -R(30, 95); } break; } }
      }
    }
    { float sl = ftan(angle), want = full * level, lo = -320, hi = 490; for (int i = 0; i < 14; i++) { float m = (lo + hi) * 0.5f; if (area(m, sl) > want) lo = m; else hi = m; } yMid = (lo + hi) * 0.5f; }
    for (int k = 0; k < 2; k++) { float h = (dt > 0.05f ? 0.05f : dt) * 0.5f; for (int i = 0; i < WN; i++) { float f = -18.5f * wy[i] + ((float)i / (WN - 1) - 0.5f) * rate * -220; if (i) f += 40 * (wy[i - 1] - wy[i]); if (i < WN - 1) f += 40 * (wy[i + 1] - wy[i]); wv[i] = clf((wv[i] + f * h) * (1 - 2.8f * h), -145, 145); } for (int i = 0; i < WN; i++) wy[i] = clf(wy[i] + wv[i] * h, -22, 22); wy[0] *= 0.94f; wy[WN - 1] *= 0.94f; }
    wavesAt(); pool();
    const float gx = fsin(angle), gy = fcos(angle);  // 重力在画面里的方向：始终垂直于水面
    for (auto& d : drop) if (d.a > 0.03f) {
      if (d.slide) { d.vx += gx * 330 * dt; d.x += d.vx * dt; d.y = surface(d.x) + d.vy; }  // 贴着水面流向缸口
      else { d.vx += gx * 420 * dt; d.vy += gy * 420 * dt; d.x += d.vx * dt; d.y += d.vy * dt; if (d.vy > 0 && d.x > 2 && d.x < 478 && d.y > surface(d.x)) { ripple(d.x, surface(d.x), 14, 0.35f, 0); d.a = 0; } }  // 溅起的水珠在空气里，落回水面就消失
      d.a -= dt * 0.25f; if (d.x < -8 || d.x > 488 || d.y > 490) d.a = 0;
    }
    if (lureOn) { lureAge += dt; if (lureAge >= 5.4f) lureOn = false; float x = lureX, y = lureY; toWater(x, y); lureX = mixf(lureX, x, ease(dt * 8)); lureY = mixf(lureY, y, ease(dt * 8)); }
    for (auto& m : mote) { m.x += (m.vx + fsin(time * 0.45f + m.ph) * 2.5f) * dt; m.y += m.vy * dt; if (m.x < -6) m.x = 486; if (m.x > 486) m.x = -6; if (m.y < surface(m.x) + 4) { m.x = R(px0, px1); m.y = sand(m.x) - 8; } }
    for (int i = 0; i < 32; i++) { Bubble& b = bub[i]; if (!b.on) continue; b.y -= b.v * gy * dt; b.bx = clf(b.bx - b.v * gx * dt, 6, 474); b.x = b.bx + fsin(time * b.wf + b.ph) * b.wa; float sy = surface(b.x), sd = sand(b.x), dep = sd - sy < 20 ? 20 : sd - sy; b.dr = b.r * (1 + clf((sd - b.y) / dep, 0, 1) * 0.28f); if (b.y <= sy + 3 || sy >= sd - 8) { if (dep > 22) ripple(clf(b.x, 8, 472), clf(sy, 4, 472), 10 + b.r * 2.2f, 0.3f, 0); if (b.temp) b.on = false; else { newBubble(b, i); b.bx = b.x = R(px0, px1); b.y = sand(b.x) - 2; } } }
    for (auto& r : rip) if (r.a > 0) { r.r += (r.m - r.r) * (dt * 4.6f > 1 ? 1 : dt * 4.6f) + 14 * dt; r.a -= dt * 0.68f; if (r.a <= 0.02f || r.r >= r.m) r.a = 0; }
    for (int i = 0; i < nfood; i++) { Food& f = food[i]; float bot = sand(f.x) - 5; if (f.y < bot - 1) f.x += 17 * gx * dt; f.y += 17 * gy * dt; f.x = clf(f.x + fsin(time * 2 + f.ph) * 6 * dt, 12, 468); float sy = surface(f.x) + 3; if (f.y < sy) f.y = sy; if (f.y > bot) f.y = bot; }
    for (int i = 0; i < nf; i++) swim(i, s);
    build();
  }

  /** 画第 y0 行开始的 n 行 */
  void band(Pix* out, int y0, int n) {
    for (int y = y0; y < y0 + n; y++) { air(y); for (int i = 0; i < ni; i++) { const Item& t = item[i]; if (y < t.y0 || y > t.y1) continue; if (t.type == PATH) path(t, y); else if (t.type == GLOW) glow(t, y); else if (t.type == RING) ring(t, y); else if (t.type == WATER) waterRow(y); else if (t.type == TOP) topRow(y); else sandRow(y); } if (y < 0.4f * H) glass(y); hudRow(y); pack(out + (y - y0) * W, row, W, y); }
  }

 private:
  static constexpr float FULL = 44, MINL = 0.16f, K = W / 480.0f; static const int WN = 33, NI = FINE ? 760 : 330, NP = FINE ? 7600 : 2900; enum { CRUISE, GATHER, SCATTER, LEAVE }; enum { PATH, GLOW, RING, WATER, TOP, SAND };
  static const Species& SP(int i) {
    static const Species S[4] = {
      {0.34f, 0.45f, 0.55f, 0.22f, 0.44f, 44, 62, 34, 52, {0x2466FF, 0x18D4EE, 0x0E4C7C}, 0xF05BB8, 0x20D6E8, 0x63FFFF, 0xFFD452, 0x8CF6FF, 0x20D6E8, 204, 46, 56},
      {0.50f, 0.46f, 0.54f, 0.24f, 0.66f, 48, 68, 22, 34, {0xFF4D7D, 0xF6A6FF, 0x392858}, 0x29E0D0, 0xFF82C3, 0xFF9D3D, 0x29E0D0, 0xFFD9F2, 0xE15FFF, 184, 36, 56},
      {0.70f, 0.49f, 0.51f, 0.19f, 0.48f, 38, 54, 18, 28, {0xFFCB45, 0xFF72C4, 0x3B4F9E}, 0x5CE884, 0xFFD34D, 0x5CE6FF, 0xFFE57A, 0xFFF0A6, 0xFFB44D, 184, 36, 51},
      {0.43f, 0.46f, 0.54f, 0.25f, 0.60f, 40, 58, 25, 40, {0x3EEEA4, 0x6B7CFF, 0x1D2D59}, 0xE56FFF, 0x28D6E8, 0xFFD857, 0x46FFD8, 0x9CFFDF, 0x4CE6A0, 199, 38, 56}};
    return S[i];
  }
  struct Fish { int sp, dir, mode; float depth, L, face, x, y, vx, vy, base, ty, pitch, ph, fp, wt, tc, wait, boost, mt, oa, orr, os, seed; } fish[MAXF]; struct Food { float x, y, ph; } food[MAXFOOD];
  struct Plant { float x, h, ph, fr, sw; int n; bool back; } plant[14]; struct Stone { float x, y, rx, ry; int k; } stone[24]; struct Speck { float x, y, r, a; } speck[FINE ? 65 : 30]; struct Mote { float x, y, r, vx, vy, ph, a; } mote[24];
  struct Bubble { float bx, x, y, r, dr, v, wa, wf, ph; bool on, temp; } bub[32]; struct Rip { float x, y, r, m, a; int c; bool flat; } rip[18]; struct Drop { float x, y, vx, vy, r, a; bool slide; } drop[24];
  /** 一条图形。g*：渐变方向；t 从 0 到 255 对应 c0→c1→c2 */
  struct Item { uint8_t type, clip; int16_t y0, y1; uint16_t p, n; uint32_t c[3]; uint8_t a[3]; int16_t gx, gy; int32_t dx, dy; int16_t body; } item[NI]; struct Pt { int16_t x, y; } pt[NP]; int ni = 0, np = 0;
  Rng rng; int th = 0, nf = 0, nfood = 0; float time = 0, target = 0, angle = 0, angV = 0, level = 1, yMid = 44, full = 1, wy[WN], wv[WN], sandS[25], px0 = 24, px1 = 456, deepX = 240, depthMax = 360, lureX = 0, lureY = 0, lureAge = 0, dropAcc = 0; bool draining = false, refilling = false, lureOn = false;
  int16_t sy[W + 1], sd[W + 1]; int syLo = 0, syHi = 0; float surfS[61]; uint32_t row[W]; uint16_t cov[W + 2], cov2[W + 2]; uint32_t wc[2];

  float R(float a, float b) { return a + (b - a) * (float)(rng.next() >> 8) / 16777216.0f; }
  static float sand(float x) { x = clf(x, 0, 480); return 424 + fsin(x * 0.0145f + 0.5f) * 6.5f + fcos(x * 0.032f - 0.8f) * 3.2f; }
  float area(float m, float sl) const { float a = 0; for (int i = 0; i <= 24; i++) { float e = m - (i * 20 - 240) * sl; if (e < 0) e = 0; float h = sandS[i] - e; if (h > 0) a += i == 0 || i == 24 ? h * 0.5f : h; } return a * 20; }
  /** 水面先按 8 个单位一格算好，其他地方查表 */
  void wavesAt() {
    float sl = ftan(angle); for (int i = 0; i <= 60; i++) { float x = i * 8.0f, u = x / 480 * (WN - 1); int k = (int)u; if (k > WN - 2) k = WN - 2; float w = wy[k] + (wy[k + 1] - wy[k]) * (u - k); surfS[i] = yMid - (x - 240) * sl + w + fsin(x * 0.032f + time * 1.85f) * 1.7f + fcos(x * 0.017f - time * 1.1f) * 0.9f; }
    syLo = 32000; syHi = -32000; for (int i = 0; i <= W; i++) { float x = i / K; sy[i] = (int16_t)clf(surface(x) * K * 16, -4000, 16.0f * H); if (sy[i] < syLo) syLo = sy[i]; if (sy[i] > syHi) syHi = sy[i]; if (time < 0.2f) sd[i] = (int16_t)(sand(x) * K * 16); }
  }
  float surface(float x) const { x = clf(x, 0, 479.9f) / 8; int i = (int)x; return surfS[i] + (surfS[i + 1] - surfS[i]) * (x - i); }
  void inject(float x, float v) { int c = (int)(clf(x / 480, 0, 1) * (WN - 1) + 0.5f); static const float w[5] = {0.353f, 0.823f, 1, 0.823f, 0.353f}; for (int j = -2; j <= 2; j++) if (c + j >= 0 && c + j < WN) wv[c + j] = clf(wv[c + j] + v * w[j + 2], -160, 160); }
  void ripple(float x, float y, float m, float a, int c) { Rip* q = &rip[0]; for (auto& r : rip) if (r.a < q->a) q = &r; q->x = x; q->y = y; q->r = 4; q->m = m; q->a = a; q->c = c; q->flat = fabsf_(y - surface(x)) < 14; }
  void newBubble(Bubble& b, int i) { float a = i % 3 == 0 ? 74 : i % 3 == 1 ? 404 : R(24, 456); b.bx = b.x = clf(a + R(-20, 20), 18, 462); b.y = sand(b.x) - 2; b.r = b.dr = R(1.8f, 4.2f); b.v = R(26, 52); b.wa = R(3, 8.5f); b.wf = R(1.8f, 3.3f); b.ph = R(0, PI2); b.on = true; b.temp = false; }
  void temp(Bubble& b, float x, float y, float v0, float v1) { b.bx = b.x = x; b.y = clf(y, surface(x) + 8, sand(x) - 6); b.r = b.dr = R(1.4f, 3.4f); b.v = R(v0, v1); b.wa = R(3, 8); b.wf = R(3, 5.2f); b.ph = R(0, PI2); b.on = b.temp = true; }
  void toWater(float& x, float& y) { x = clf(x, 18, 462); float a = surface(x) + 18, b = sand(x) - 22; if (a < 10) a = 10; if (a >= b) { x = clf(deepX, 24, 456); y = (surface(x) + sand(x)) * 0.5f; } else y = clf(y, a, b); }
  void pool() { float lo = 480, hi = 0, best = -1; for (float x = 14; x <= 466; x += 8) { float d = sand(x) - surface(x); if (d > best) { best = d; deepX = x; } if (d >= 26) { if (x < lo) lo = x; if (x > hi) hi = x; } } depthMax = best < 20 ? 20 : best; if (hi - lo < 64) { px0 = clf(deepX - 38, 14, 390); px1 = clf(deepX + 38, 90, 466); } else { px0 = lo; px1 = hi; } }
  void spawn(Fish& f, int sp, bool first) {
    const Species& s = SP(sp); f.sp = sp; f.depth = R(0.45f, 1); f.L = R(s.l0, s.l1) * mixf(0.72f, 1.08f, f.depth); f.dir = rng.range(0, 1) ? 1 : -1; f.face = f.dir; f.base = R(s.v0, s.v1) * mixf(0.72f, 1.08f, f.depth); f.x = first ? R(40, 440) : f.dir > 0 ? -f.L * 1.45f : 480 + f.L * 1.45f;
    float a = surface(f.x) + 28, b = sand(f.x) - 30; if (b < a + 10) b = a + 10; f.y = R(a, b); f.vx = f.dir * f.base; f.vy = 0; f.ty = clf(f.y + R(-55, 55), a, b); f.pitch = 0; f.ph = R(0, PI2); f.fp = R(0, PI2); f.wt = R(1.8f, 4.5f); f.tc = R(6, 14); f.wait = first ? 0 : R(0.25f, 1.3f); f.boost = f.mt = 0; f.mode = CRUISE; f.oa = R(0, PI2); f.orr = R(20, 58); f.os = (rng.range(0, 1) ? 1 : -1) * R(0.65f, 1.35f); f.seed = R(0, 100);
  }
  void swim(int i, float dt) {
    Fish& f = fish[i]; if (dt <= 0) return; if (f.wait > 0) { f.wait -= dt; return; }
    const Species& s = SP(f.sp); bool confine = level < 0.8f || fabsf_(target) >= 12; f.wt -= dt; f.tc -= dt; if (f.boost > 0) f.boost -= dt; float ls = surface(f.x), lb = sand(f.x), pad = clf(f.L * s.bh * 0.56f, 12, 26), yT = ls + pad, yB = lb - pad, vx = f.dir * f.base, vy; if (yB < yT + 4) yB = yT + 4;
    int bite = -1; float bd = 1e9f; if (f.mode != SCATTER) for (int k = 0; k < nfood; k++) { float dx = food[k].x - f.x, dy = food[k].y - f.y, d = dx * dx + dy * dy; if (d < bd) { bd = d; bite = k; } }
    if (bite >= 0) {
      float mx = f.x + f.dir * f.L * 0.42f, dx = food[bite].x - mx, dy = food[bite].y - f.y, d = fsqrt_(dx * dx + dy * dy) + 0.01f, v = clf(d * 1.9f, 26, f.base * 2.5f); vx = dx / d * v; vy = dy / d * v; if (food[bite].x - f.x > 8) f.dir = 1; else if (food[bite].x - f.x < -8) f.dir = -1;
      if (d < 13 || bd < 260) { ripple(food[bite].x, food[bite].y, 15, 0.45f, 1); food[bite] = food[--nfood]; eaten++; f.boost = 0.5f; f.ty = clf(f.y - R(20, 80), yT, yB); }
    } else if (f.mode == GATHER) {
      f.mt -= dt; f.oa += f.os * dt; float x = lureX + fcos(f.oa) * f.orr, y = lureY + fsin(f.oa * 1.1f) * f.orr * 0.52f; toWater(x, y); float dx = x - f.x, dy = y - f.y, d = fsqrt_(dx * dx + dy * dy), v = clf(d * 1.55f, 16, f.base * 2.15f); vx = d > 4 ? dx / d * v : -fsin(f.oa) * 14; vy = d > 4 ? dy / d * v : fsin(f.oa) * 10; if (fabsf_(vx) > 3) f.dir = vx >= 0 ? 1 : -1;
      if (f.mt <= 0) { f.mode = LEAVE; f.mt = R(1.3f, 2.2f); f.dir = f.x - lureX >= 0 ? 1 : -1; f.boost = 0.55f; f.ty = clf(f.y + R(-65, 65), yT, yB); }
    } else if (f.mode == SCATTER) { f.mt -= dt; vx = f.dir * f.base * 2.45f; vy = (f.ty - f.y) * 1.1f; if (f.mt <= 0) { f.mode = CRUISE; f.wt = R(1.6f, 3.4f); } }
    else if (f.mode == LEAVE) { f.mt -= dt; vx = f.dir * f.base * 1.38f; vy = (f.ty - f.y) * 0.78f; if (f.mt <= 0) { f.mode = CRUISE; f.wt = R(2, 4.2f); } }
    else { if (f.wt <= 0) { f.wt = R(2.2f, 4.8f); f.ty = clf(f.y + R(-75, 75) + (mood == 2 ? 45 : 0), yT, yB); } if (f.tc <= 0 && f.x > px0 + 48 && f.x < px1 - 48 && R(0, 1) < dt * 0.14f) { f.dir = -f.dir; f.tc = R(7, 15); } vy = clf((f.ty - f.y) * 0.75f + fsin(time * 1.15f + f.seed) * 7, -48, 48); }
    for (int j = 0; j < nf; j++) { const Fish& o = fish[j]; if (j == i || o.wait > 0 || fabsf_(o.depth - f.depth) > 0.3f) continue; float dx = f.x - o.x, dy = f.y - o.y, m = (f.L + o.L) * (f.mode == GATHER ? 0.36f : 0.52f), d2 = dx * dx + dy * dy; if (d2 > 0.25f && d2 < m * m) { float d = fsqrt_(d2), p = (m - d) / m * 28; vx += dx / d * p * (f.mode == GATHER ? 0.5f : 0.25f); vy += dy / d * p; } }
    float edge = (px1 - px0) * 0.22f; if (edge > 28) edge = 28; if (bite < 0 && (confine || f.mode == SCATTER || f.mode == GATHER)) { if (f.x < px0 + edge && vx < 0) { f.dir = 1; vx = -vx * 0.8f + 16; } else if (f.x > px1 - edge && vx > 0) { f.dir = -1; vx = -vx * 0.8f - 16; } }
    if (lb - ls < pad * 2 + 10) { f.dir = deepX >= f.x ? 1 : -1; vx = f.dir * (f.base * 1.15f > 24 ? f.base * 1.15f : 24); }
    f.face = mixf(f.face, f.dir, ease(dt * (f.mode == SCATTER ? 9.5f : 5.2f))); vx *= (0.48f + 0.52f * fabsf_(f.face)) * (f.boost > 0 && f.mode != GATHER ? 1 + 0.55f * (f.boost > 1 ? 1 : f.boost) : 1); f.vx = mixf(f.vx, vx, ease(dt * (f.mode == SCATTER ? 7.5f : f.mode == GATHER || bite >= 0 ? 4.4f : 3))); f.vy = mixf(f.vy, vy, ease(dt * (f.mode == SCATTER ? 6 : 3))); f.x += f.vx * dt; f.y += f.vy * dt;
    float a = surface(f.x), b = sand(f.x), av = b - a, q = pad < av * 0.42f ? pad : av * 0.42f; if (av > 16) { if (f.y < a + q) { if (a + q - f.y > 10 && rng.range(0, 3) == 0) ripple(clf(f.x, 12, 468), a + 2, 16, 0.38f, 0); f.y = a + q; f.vy = fabsf_(f.vy) * 0.3f + 8; } if (f.y > b - q) { f.y = b - q; f.vy = -fabsf_(f.vy) * 0.3f - 4; } } else { f.y = (a + b) * 0.5f; f.x = mixf(f.x, deepX, ease(dt * 3.5f)); }
    if (confine) f.x = clf(f.x, px0 - 6 < 10 ? 10 : px0 - 6, px1 + 6 > 470 ? 470 : px1 + 6);
    float sp = fabsf_(f.vx) > 22 ? fabsf_(f.vx) : 22; f.pitch = mixf(f.pitch, clf(fatan(f.vy, sp) * 0.72f - f.dir * angle * 0.56f, -0.6f, 0.6f), ease(dt * 5.2f)); float sm = fsqrt_(f.vx * f.vx + f.vy * f.vy); f.ph += dt * (3.6f + sm * 0.12f + (f.mode == SCATTER ? 5.6f : 0)); f.fp += dt * (4.2f + sm * 0.06f); if (f.ph > PI2 * 50) f.ph -= PI2 * 50; if (f.fp > PI2 * 50) f.fp -= PI2 * 50;
    float mg = f.L * 1.48f; if (!confine && f.mode == CRUISE && bite < 0 && ((f.dir > 0 && f.x > 480 + mg) || (f.dir < 0 && f.x < -mg))) spawn(f, f.sp, false);
  }

  // ---------- 生成图形表 ----------
  float tx = 0, ty_ = 0, tc = 1, ts = 0, tf = 1; int ga = 256, start = 0;  // 当前坐标变换与整体透明度
  void at(float x, float y) { if (np >= NP) return; float X = x * tc - y * ts, Y = x * ts + y * tc; pt[np].x = (int16_t)clf((tx + X * tf) * K * 16, -16000, 16000); pt[np].y = (int16_t)clf((ty_ + Y) * K * 16, -16000, 16000); np++; lx = x; ly = y; }
  float lx = 0, ly = 0;
  void quad(float cx, float cy, float x, float y) { const int n = FINE ? 7 : 4; float ax = lx, ay = ly; for (int i = 1; i <= n; i++) { float t = (float)i / n, u = 1 - t; at(u * u * ax + 2 * u * t * cx + t * t * x, u * u * ay + 2 * u * t * cy + t * t * y); } }
  void cubic(float a, float b, float c, float d, float x, float y) { const int n = FINE ? 9 : 5; float ax = lx, ay = ly; for (int i = 1; i <= n; i++) { float t = (float)i / n, u = 1 - t; at(u * u * u * ax + 3 * u * u * t * a + 3 * u * t * t * c + t * t * t * x, u * u * u * ay + 3 * u * u * t * b + 3 * u * t * t * d + t * t * t * y); } }
  void begin() { start = np; }
  Item* put(int type) { if (ni >= NI) return nullptr; Item& t = item[ni++]; t.type = (uint8_t)type; t.clip = 0; t.body = -1; t.y0 = 0; t.y1 = H - 1; t.dx = t.dy = 0; t.gx = t.gy = 0; t.p = t.n = 0; return &t; }
  Item* fill(uint32_t c, int a) {
    Item* t = put(PATH); if (!t) { np = start; return nullptr; } int lo = 32000, hi = -32000; for (int i = start; i < np; i++) { if (pt[i].y < lo) lo = pt[i].y; if (pt[i].y > hi) hi = pt[i].y; }
    if (np - start < 3 || hi < 0 || lo >= H * 16) { ni--; np = start; return nullptr; } t->p = (uint16_t)start; t->n = (uint16_t)(np - start); t->y0 = (int16_t)(lo < 0 ? 0 : lo >> 4); t->y1 = (int16_t)(hi >= H * 16 ? H - 1 : hi >> 4); for (int i = 0; i < 3; i++) { t->c[i] = c; t->a[i] = (uint8_t)((a > 255 ? 255 : a < 0 ? 0 : a) * ga >> 8); } start = np; return t;
  }
  /** 沿局部坐标 (x0,y0)→(x1,y1) 渐变 */
  Item* grad(Item* t, float x0, float y0, float x1, float y1, uint32_t c1, int a1, uint32_t c2, int a2) {
    if (!t) return t; t->c[1] = c1; t->a[1] = (uint8_t)(a1 * ga >> 8); t->c[2] = c2; t->a[2] = (uint8_t)(a2 * ga >> 8); float X0 = (tx + (x0 * tc - y0 * ts) * tf) * K, Y0 = (ty_ + x0 * ts + y0 * tc) * K, X1 = (tx + (x1 * tc - y1 * ts) * tf) * K, Y1 = (ty_ + x1 * ts + y1 * tc) * K, dx = X1 - X0, dy = Y1 - Y0, d = dx * dx + dy * dy; if (d < 1) d = 1; t->gx = (int16_t)X0; t->gy = (int16_t)Y0; t->dx = (int32_t)(dx / d * 255 * 256); t->dy = (int32_t)(dy / d * 255 * 256); return t;
  }
  void ell(float cx, float cy, float rx, float ry, float rot, uint32_t c, int a, int body = -1, int clip = 0) { const int n = FINE ? 18 : rx * K < 5 ? 8 : 12; float co = fcos(rot), si = fsin(rot); begin(); for (int i = 0; i < n; i++) { float w = PI2 * i / n, x = fcos(w) * rx, y = fsin(w) * ry; at(cx + x * co - y * si, cy + x * si + y * co); } Item* t = fill(c, a); if (t) { t->body = (int16_t)body; t->clip = (uint8_t)clip; } }
  void line(const float* p, int n, float w, uint32_t c, int a, int body = -1, int clip = 0) {  // p：x,y,x,y…
    begin(); for (int s = 1; s >= -1; s -= 2) for (int k = 0; k < n; k++) { int i = s > 0 ? k : n - 1 - k, q = i ? i - 1 : 0, r = i < n - 1 ? i + 1 : i; float dx = p[r * 2] - p[q * 2], dy = p[r * 2 + 1] - p[q * 2 + 1], d = fsqrt_(dx * dx + dy * dy) + 0.001f; at(p[i * 2] - dy / d * w * 0.5f * s, p[i * 2 + 1] + dx / d * w * 0.5f * s); } Item* t = fill(c, a); if (t) { t->body = (int16_t)body; t->clip = (uint8_t)clip; }
  }
  void round(int type, float cx, float cy, float rx, float ry, uint32_t c, int a, int clip, float lw = 0) { Item* t = put(type); if (!t) return; if (np + 2 > NP) { ni--; return; } t->c[0] = c; t->a[0] = (uint8_t)clampi(a * ga >> 8, 0, 255); t->clip = (uint8_t)clip; t->p = (uint16_t)np; t->n = 2; t->gx = (int16_t)(lw * K * 16); pt[np].x = (int16_t)clf(cx * K * 16, -16000, 16000); pt[np].y = (int16_t)clf(cy * K * 16, -16000, 16000); np++; pt[np].x = (int16_t)(rx * K * 16 < 8 ? 8 : rx * K * 16); pt[np].y = (int16_t)(ry * K * 16 < 8 ? 8 : ry * K * 16); int e = pt[np].y + t->gx + 16; np++; int lo = (pt[np - 2].y - e) >> 4, hi = (pt[np - 2].y + e) >> 4; if (hi < 0 || lo >= H) { ni--; np -= 2; return; } t->y0 = (int16_t)(lo < 0 ? 0 : lo); t->y1 = (int16_t)(hi >= H ? H - 1 : hi); }

  void build() {
    ni = np = 0; ga = 256; tx = ty_ = ts = 0; tc = tf = 1;
    for (auto& p : plant) if (p.back) weed(p);
    put(WATER);
    for (auto& m : mote) dot(m.x, m.y, m.r, 0xAFF0FC, (int)(m.a * (0.65f + 0.35f * fsin(time * 1.8f + m.ph)) * 255), 1);
    if (lureOn) { float rem = 5.4f - lureAge, a = rem < 1.2f ? rem / 1.2f : 1, pu = 0.5f + 0.5f * fsin(time * 5.2f), r = 10 + pu * 5; round(GLOW, lureX, lureY, r * 2.6f, r * 2.6f, 0x5CEBFF, (int)(150 * a), 1); round(GLOW, lureX, lureY, r * 1.5f, r * 1.5f, 0xFFEA96, (int)(235 * a), 1); round(RING, lureX, lureY, 14 + pu * 2.5f, 14 + pu * 2.5f, 0xFFE082, (int)(184 * a * rem / 5.4f), 1, 1.8f); dot(lureX, lureY, 3.2f, 0xFFF8DC, (int)(242 * a), 1); }
    int o[MAXF], n = 0; for (int i = 0; i < nf; i++) if (fish[i].wait <= 0) { int j = n++; while (j > 0 && fish[o[j - 1]].depth > fish[i].depth) { o[j] = o[j - 1]; j--; } o[j] = i; } for (int i = 0; i < n; i++) draw(fish[o[i]]); ga = 256; tx = ty_ = ts = 0; tc = tf = 1;
    for (int i = 0; i < nfood; i++) { round(GLOW, food[i].x, food[i].y, 11, 11, 0xFFB347, 110, 1); dot(food[i].x, food[i].y, 3.4f, 0xFFC46B, 250, 1); }
    for (auto& p : plant) if (!p.back) weed(p);
    for (auto& b : bub) if (b.on) { int a = (int)(clf((b.y - surface(b.x)) / 60, 0.15f, 0.78f) * 255); round(RING, b.x, b.y, b.dr, b.dr, 0xAFEBFA, a, 0, 1.25f); dot(b.x - b.dr * 0.32f, b.y - b.dr * 0.32f, b.dr * 0.3f < 0.8f ? 0.8f : b.dr * 0.3f, 0xEBFCFF, a * 85 / 100, 0); }
    static const uint32_t RC[4] = {0x82EBFA, 0xFFE080, 0xAFF5FF, 0xFFFFFF}; for (auto& r : rip) if (r.a > 0) round(RING, r.x, r.y, r.r, r.r * (r.flat ? 0.34f : 0.9f), RC[r.c], (int)(r.a * 255), 0, r.c ? 1.9f : 1.35f);
    for (auto& d : drop) if (d.a > 0.03f) { float v = fsqrt_(d.vx * d.vx + d.vy * d.vy) + 1, q = 1 + v * 0.0035f, c, e; if (d.slide) { c = fcos(angle); e = -fsin(angle); q = 3.4f; } else { c = d.vx / v; e = d.vy / v; }  // 沿运动方向拉长
      begin(); for (int i = 0; i < 9; i++) { float w = PI2 * i / 9, x = fcos(w) * d.r * q, y = fsin(w) * d.r * (d.slide ? 0.5f : 0.8f); at(d.x + x * c - y * e, d.y + x * e + y * c); } fill(d.slide ? 0xC8F8FF : 0x80ECFF, (int)(d.a * (d.slide ? 150 : 255))); }
    put(TOP); if (refilling) { float h = clf(surface(145), 6, 400), w = 3 + fsin(time * 28) * 0.7f; float k = h * ftan(angle); begin(); at(145 - k - w, 0); at(145 - k + w, 0); at(145 + w, h); at(145 - w, h); grad(fill(0xBEF8FF, 217), 145, 0, 145, h, 0x94EEFB, 166, 0x69E0F8, 115); ell(145, h, 16 + fsin(time * 22) * 3, 4.5f, 0, 0xE1FCFF, 184); }
    put(SAND); for (auto& s : speck) dot(s.x, s.y, s.r, 0xFFECC3, (int)s.a, 0);
    static const uint32_t SC[3] = {0x6D6255, 0x8E7C64, 0xA38D6F}; for (auto& s : stone) { ell(s.x, s.y + s.ry * 0.35f, s.rx * 1.05f, s.ry * 0.85f, 0, 0x140F0A, 64); ell(s.x, s.y, s.rx, s.ry, 0, SC[s.k], 255); if (FINE) ell(s.x - s.rx * 0.22f, s.y - s.ry * 0.28f, s.rx * 0.48f, s.ry * 0.35f, 0, 0xFFF0D2, 46); }
  }
  void dot(float x, float y, float r, uint32_t c, int a, int clip) { if (r * K < 0.55f) { a = (int)(a * r * K / 0.55f); r = 0.55f / K; } round(GLOW, x, y, r * 1.35f, r * 1.35f, c, a + a / 2 > 255 ? 255 : a + a / 2, clip | 4); }
  void weed(const Plant& p) {
    float by = sand(p.x) + 3, sx = surface(p.x); const int n = FINE ? 10 : 6; static const float E[11] = {0.000f, 0.561f, 0.838f, 0.978f, 0.997f, 0.931f, 0.810f, 0.640f, 0.445f, 0.229f, 0.000f};
    for (int b = 0; b < p.n; b++) {
      float spr = (b - (p.n - 1) * 0.5f) * 8, bh = p.h * (b == 1 ? 1 : 0.76f + b * 0.06f), X[11], Y[11], Wd[11]; for (int i = 0; i <= n; i++) { float t = (float)i / n, y = by - bh * t; bool in = y >= sx - 2; float k = t * 10; int e = (int)k; if (e > 9) e = 9; X[i] = p.x + spr * (0.4f + t * 0.9f) + fsin(time * p.fr + p.ph + b * 0.85f - t * 2.1f) * t * t * p.sw * (in ? 1 : 0.35f) + angle * t * (in ? 18 : 30); float up = (sx - y) * 0.18f; Y[i] = y + (in ? 0 : up > 18 ? 18 : up); Wd[i] = (p.back ? 4.8f : 5.4f) * (E[e] + (E[e + 1] - E[e]) * (k - e)) * (1 - 0.18f * t) + (1 - t) * 1.3f; }
      begin(); for (int i = 0; i <= n; i++) at(X[i] - Wd[i], Y[i]); for (int i = n; i >= 0; i--) at(X[i] + Wd[i], Y[i]); int a = p.back ? 158 : 230; Item* t = fill(p.back ? 0x1C5C4A : 0x36996C, a); grad(t, p.x, by, X[n], Y[n], p.back ? 0x2F8C6A : 0x64D898, a, p.back ? 0x44B386 : 0x9CF5C2, a);
      if (FINE) { float q[22]; for (int i = 0; i <= n; i++) { q[i * 2] = X[i]; q[i * 2 + 1] = Y[i]; } line(q, n + 1, 0.8f, p.back ? 0x82E6B9 : 0xD2FFE4, p.back ? 46 : 77); }
    }
  }
  void draw(const Fish& f) {
    static const float ENV[4][14] = {{0.000f, 0.679f, 0.892f, 0.982f, 0.999f, 0.964f, 0.893f, 0.796f, 0.680f, 0.552f, 0.416f, 0.277f, 0.137f, 0.000f}, {0.000f, 0.765f, 0.943f, 0.998f, 0.985f, 0.930f, 0.845f, 0.742f, 0.627f, 0.503f, 0.377f, 0.249f, 0.123f, 0.000f}, {0.000f, 0.572f, 0.812f, 0.942f, 0.996f, 0.991f, 0.941f, 0.856f, 0.744f, 0.612f, 0.467f, 0.313f, 0.156f, 0.000f}, {0.000f, 0.652f, 0.873f, 0.974f, 1.000f, 0.973f, 0.907f, 0.812f, 0.697f, 0.567f, 0.429f, 0.286f, 0.142f, 0.000f}};
    static const float PW[14] = {0.0000f, 0.0112f, 0.0378f, 0.0768f, 0.1271f, 0.1878f, 0.2584f, 0.3385f, 0.4276f, 0.5254f, 0.6318f, 0.7465f, 0.8693f, 1.0000f};
    const Species& s = SP(f.sp); const float L = f.L, B = L * s.bh; Pt2 u[14], w[14]; for (int i = 0; i < 14; i++) { float t = i / 13.0f, x = (0.5f - t) * L, k = ENV[f.sp][i] * (1 - s.tailR) + s.tailR * t * t, y = PW[i] * L * 0.044f * fsin(f.ph - t * 3.1f); u[i].x = w[i].x = x; u[i].y = y - B * s.top * k; w[i].y = y + B * s.bot * k; }
    tx = f.x; ty_ = f.y; tf = fabsf_(f.face) < 0.04f ? (f.face >= 0 ? 0.04f : -0.04f) : f.face; tc = fcos(f.pitch); ts = fsin(f.pitch); ga = (int)(256 * mixf(mood == 2 ? 0.5f : 0.58f, 1, (f.depth - 0.45f) / 0.55f)); if (ga > 256) ga = 256;
    round(GLOW, f.x, f.y, L * 0.86f * fabsf_(tf) + 2, B * 1.15f, s.glow, s.aG, 1);
    const float bx = -0.5f * L, byy = (u[13].y + w[13].y) * 0.5f, tl = L * s.tailLen * (0.78f + 0.22f * fabsf_(fcos(f.ph - 3.1f))), lag = fsin(f.ph - 3.9f) * L * 0.125f, sp = 0.88f + 0.12f * fabsf_(fsin(f.ph - 3.4f)), cy = byy + lag; float ray[9][2]; int nr = 0;
    begin();
    if (f.sp == 0) { float a = cy - B * 0.62f * sp, b = cy + B * 0.62f * sp, mx = bx - tl * 0.46f, my = byy + lag * 0.55f; at(u[13].x + 2, u[13].y); quad(bx - tl * 0.45f, u[13].y + lag * 0.35f - B * 0.48f, bx - tl, a); quad(mx + 2, my - 2, mx, my); quad(mx + 2, my + 2, bx - tl, b); quad(bx - tl * 0.45f, w[13].y + lag * 0.35f + B * 0.48f, w[13].x + 2, w[13].y); R2(ray, nr, bx - tl, a); R2(ray, nr, mixf(bx - tl, mx, 0.45f), mixf(a, my, 0.45f)); R2(ray, nr, mixf(bx - tl, mx, 0.45f), mixf(b, my, 0.45f)); R2(ray, nr, bx - tl, b); }
    else if (f.sp == 1) { float a = cy - B * 0.72f * sp, b = cy + B * 0.68f * sp; at(u[13].x + 3, u[13].y); cubic(bx - tl * 0.25f, u[13].y - B * 0.65f, bx - tl * 0.72f, a - B * 0.14f, bx - tl, a); quad(bx - tl * 0.85f, cy - B * 0.16f, bx - tl * 0.56f, byy + lag * 0.75f); quad(bx - tl * 0.82f, cy + B * 0.18f, bx - tl * 0.96f, b); cubic(bx - tl * 0.7f, b + B * 0.14f, bx - tl * 0.25f, w[13].y + B * 0.62f, w[13].x + 3, w[13].y); for (int r = 0; r <= 6; r++) R2(ray, nr, bx - tl * (0.94f - fsin(r / 12.0f * PI2) * 0.3f), mixf(a, b, r / 6.0f)); }
    else if (f.sp == 2) { float a = cy - B * 0.42f * sp, b = cy + B * 0.42f * sp, mx = bx - tl * 0.68f, my = byy + lag * 0.6f; at(u[13].x + 2, u[13].y); quad(bx - tl * 0.5f, u[13].y - B * 0.22f, bx - tl * 1.05f, a); quad(mx, cy - B * 0.08f, mx, my); quad(mx, cy + B * 0.08f, bx - tl * 1.05f, b); quad(bx - tl * 0.5f, w[13].y + B * 0.22f, w[13].x + 2, w[13].y); R2(ray, nr, bx - tl * 1.05f, a); R2(ray, nr, mx, my); R2(ray, nr, bx - tl * 1.05f, b); }
    else { at(u[13].x + 2, u[13].y); for (int r = 0; r <= 8; r++) { float a = -0.92f + 1.84f * r / 8, k = 1 + 0.07f * fsin(f.ph * 1.2f + r * 1.4f); R2(ray, nr, bx - fcos(a) * tl * k, cy + fsin(a) * B * 0.68f * sp * k); if (r == 0) quad(bx - tl * 0.4f, u[13].y - B * 0.45f, ray[0][0], ray[0][1]); else at(ray[r][0], ray[r][1]); } quad(bx - tl * 0.4f, w[13].y + B * 0.45f, w[13].x + 2, w[13].y); }
    Item* q = grad(fill(s.finA, s.aA), bx, byy, bx - tl, cy, mid(s.finA, s.finB), (s.aA + s.aB) / 2, s.finB, s.aB); if (q) q->clip = 1; if (FINE) for (int i = 0; i < nr; i++) { float p[6] = {bx, byy, (bx + ray[i][0]) * 0.5f, (byy + ray[i][1]) * 0.5f, ray[i][0], ray[i][1]}; line(p, 3, 0.8f, 0xFFFFFF, 54, -1, 1); }
    auto fin = [&]() { Item* t = grad(fill(s.finA, s.aA), 0, -B * 0.35f, -L * 0.25f, -B * 1.15f, mid(s.finA, s.finB), (s.aA + s.aB) / 2, s.finB, s.aB); if (t) t->clip = 1; };
    if (f.sp == 2) { begin(); at(u[3].x, u[3].y + 1); quad(-L * 0.14f, -B * 0.92f, -L * 0.6f, -B * 1.06f + lag * 0.45f); quad(-L * 0.28f, -B * 0.52f, u[10].x, u[10].y + 1); fin(); begin(); at(w[4].x, w[4].y - 1); quad(-L * 0.12f, B * 0.94f, -L * 0.58f, B * 1.06f + lag * 0.45f); quad(-L * 0.26f, B * 0.52f, w[10].x, w[10].y - 1); Item* t = grad(fill(s.finA, s.aA), 0, B * 0.35f, -L * 0.25f, B * 1.15f, mid(s.finA, s.finB), (s.aA + s.aB) / 2, s.finB, s.aB); if (t) t->clip = 1; float p[8] = {w[3].x, w[3].y, w[3].x - L * 0.1f, w[3].y + B * 0.4f, w[3].x - L * 0.2f, w[3].y + B * 0.6f, w[3].x - L * 0.32f, w[3].y + B * 0.72f + lag * 0.3f}; line(p, 4, 1.25f, s.accent, 255, -1, 1); }
    else { int a = 4, e = f.sp == 3 ? 11 : 9; float h = B * (f.sp == 3 ? 0.56f : f.sp == 1 ? 0.44f : 0.38f); begin(); at(u[a].x, u[a].y + 2); quad(u[a + 2].x - L * 0.06f, u[a + 1].y - h, u[e].x - L * 0.12f, u[e].y - h * 0.52f + lag * 0.32f); quad(u[e].x, u[e].y - h * 0.12f, u[e].x + 2, u[e].y + 2); fin(); begin(); at(w[7].x, w[7].y - 2); quad(w[8].x - L * 0.04f, w[8].y + B * (f.sp == 3 ? 0.52f : 0.32f), w[11].x - L * 0.08f, w[11].y + B * 0.18f + lag * 0.25f); at(w[11].x + 2, w[11].y - 1); fin(); }
    begin(); for (int i = 0; i < 14; i++) at(u[i].x, u[i].y); for (int i = 13; i >= 0; i--) at(w[i].x, w[i].y); int body = ni; q = grad(fill(s.c[0], 255), 0.08f * L, -B * 0.55f, -0.06f * L, B * 0.55f, s.c[1], 255, s.c[2], 255); if (!q) return; q->clip = 1; int full_ = ga;
    if (f.sp == 0) { float m = (u[11].y + w[11].y) * 0.5f, p[8] = {L * 0.34f, -B * 0.02f, L * 0.08f, -B * 0.05f, -L * 0.2f, m * 0.5f, -L * 0.46f, m}, r[8] = {L * 0.22f, B * 0.14f, 0, B * 0.13f, -L * 0.24f, w[11].y * 0.35f + B * 0.05f, -L * 0.46f, w[11].y * 0.6f}; line(p, 4, B * 0.16f < 1.8f ? 1.8f : B * 0.16f, s.accent, 217, body); line(r, 4, B * 0.09f < 1.3f ? 1.3f : B * 0.09f, s.accent2, 178, body); }
    else if (f.sp == 1) { ell(L * 0.05f, -B * 0.18f, L * 0.18f, B * 0.26f, -0.25f, s.accent, 199, body); ell(-L * 0.22f, B * 0.08f, L * 0.13f, B * 0.2f, 0.3f, s.accent2, 199, body); ell(L * 0.24f, -B * 0.08f, L * 0.09f, B * 0.16f, 0.15f, 0xFFFFFF, 44, body); }
    else if (f.sp == 2) { for (int i = 0; i < 3; i++) ell(L * (0.14f - 0.2f * i), 0, L * (i == 1 ? 0.052f : 0.036f), B * 0.72f, 0.08f, s.accent, 148, body); }
    else { ell(L * 0.02f, -B * 0.05f, L * 0.06f, B * 0.65f, 0.22f, s.accent, 168, body); ell(-L * 0.18f, B * 0.04f, L * 0.055f, B * 0.55f, 0.22f, s.accent2, 168, body); }
    begin(); at(-L * 0.6f, 0); at(L * 0.6f, 0); at(L * 0.6f, B * 0.7f); at(-L * 0.6f, B * 0.7f); q = grad(fill(0xD2FAFF, 0), 0, 0, 0, B * 0.52f, 0xD2FAFF, 28, 0xD2FAFF, 56); if (q) q->body = (int16_t)body;
    if (FINE) { float p[10]; float g = fsin(time * 3.4f + f.seed) * 0.3f; for (int i = 0; i < 5; i++) { float a = -0.82f + i * 0.42f; p[i * 2] = L * 0.19f + g + fcos(a) * B * 0.3f; p[i * 2 + 1] = fsin(a) * B * 0.3f; } line(p, 5, 1.2f, 0x0A1428, 77, body); float z[18]; for (int i = 0; i < 9; i++) { z[i * 2] = u[i + 1].x; z[i * 2 + 1] = u[i + 1].y + 0.8f; } line(z, 9, 1.05f, 0xFFFFFF, 77, -1, 1); }
    { float a = 0.45f + fsin(f.fp) * 0.28f, c = fcos(a), d = fsin(a), ox = L * 0.13f, oy = B * 0.14f; auto X = [&](float x, float y) { return ox + x * c - y * d; }; auto Y = [&](float x, float y) { return oy + x * d + y * c; }; begin(); at(ox, oy); quad(X(-L * 0.14f, -B * 0.08f), Y(-L * 0.14f, -B * 0.08f), X(-L * 0.22f, B * 0.12f), Y(-L * 0.22f, B * 0.12f)); quad(X(-L * 0.1f, B * 0.26f), Y(-L * 0.1f, B * 0.26f), X(0, B * 0.08f), Y(0, B * 0.08f)); q = grad(fill(0xFFFFFF, 107), ox, oy, X(-L * 0.22f, B * 0.2f), Y(-L * 0.22f, B * 0.2f), mid(0xFFFFFF, s.finB), 72, s.finB, 40); if (q) q->clip = 1; }
    (void)full_; float ex = L * 0.315f, ey = -B * 0.075f, er = clf(B * 0.145f, 2.3f, 4.4f); if (!FINE && er < 3) er = 3; ell(ex, ey, er + 0.7f, er + 0.7f, 0, 0x08101E, 153, -1, 1); ell(ex, ey, er, er, 0, s.iris, 255, -1, 1); ell(ex + er * 0.12f, ey, er * 0.56f, er * 0.56f, 0, 0x07121E, 255, -1, 1); ell(ex - er * 0.18f, ey - er * 0.28f, er * 0.32f, er * 0.32f, 0, 0xFFFFFF, 255, -1, 1);
    if (FINE) { float p[6] = {L * 0.495f, B * 0.02f, L * 0.45f, B * 0.05f, L * 0.415f, B * 0.035f}; line(p, 3, 1, 0x0A1624, 115, -1, 1); }
  }
  struct Pt2 { float x, y; }; static void R2(float r[][2], int& n, float x, float y) { r[n][0] = x; r[n][1] = y; n++; }
  static uint32_t mid(uint32_t a, uint32_t b) { return (a & 0xFEFEFE) / 2 + (b & 0xFEFEFE) / 2; }

  // ---------- 上色 ----------
  static uint32_t lerp(uint32_t a, uint32_t b, int t) { uint32_t rb = ((a & 0xFF00FF) * (256 - t) + (b & 0xFF00FF) * t) >> 8 & 0xFF00FF, g = ((a & 0xFF00) * (256 - t) + (b & 0xFF00) * t) >> 8 & 0xFF00; return rb | g; }
  int scan(const Item& t, int y, uint16_t* cv, int& a, int& b) {  // 一行的覆盖率，满格 = SS*16
    const Pt* p = pt + t.p; int n = t.n; a = W; b = -1; int lo = 32000, hi = -32000; for (int i = 0; i < n; i++) { if (p[i].x < lo) lo = p[i].x; if (p[i].x > hi) hi = p[i].x; } lo >>= 4; hi = (hi >> 4) + 1; if (hi < 0 || lo >= W) return 0; a = lo < 0 ? 0 : lo; b = hi >= W ? W - 1 : hi; for (int i = a; i <= b + 1; i++) cv[i] = 0;
    for (int s = 0; s < SS; s++) {
      int m = y * 16 + (16 * s + 8) / SS, k = 0; int32_t x[12]; for (int i = 0, j = n - 1; i < n; j = i++) { int y0 = p[j].y, y1 = p[i].y; if ((y0 <= m) == (y1 <= m)) continue; int32_t v = p[j].x + (int32_t)(p[i].x - p[j].x) * (m - y0) / (y1 - y0); if (k < 12) { int q = k++; while (q > 0 && x[q - 1] > v) { x[q] = x[q - 1]; q--; } x[q] = v; } }
      for (int i = 0; i + 1 < k; i += 2) { int32_t l = x[i] < a * 16 ? a * 16 : x[i], r = x[i + 1] > (b + 1) * 16 ? (b + 1) * 16 : x[i + 1]; if (r <= l) continue; int c = l >> 4, d = r >> 4; if (c == d) { cv[c] += (uint16_t)(r - l); continue; } cv[c] += (uint16_t)(16 - (l & 15)); for (int e = c + 1; e < d; e++) cv[e] += 16; cv[d] += (uint16_t)(r & 15); }
    } return 1;
  }
  int wet(int x, int y) const { int d = y * 16 + 16 - sy[x]; return d <= 0 ? 0 : d >= 16 ? 16 : d; }
  void path(const Item& t, int y) {
    int a, b; if (!scan(t, y, cov, a, b)) return; if (t.body >= 0) { int c, d; if (y < item[t.body].y0 || y > item[t.body].y1 || !scan(item[t.body], y, cov2, c, d)) return; if (c > a) a = c; if (d < b) b = d; }
    bool g = t.dx || t.dy; int32_t v = ((a - t.gx) * t.dx + (y - t.gy) * t.dy); for (int x = a; x <= b; x++, v += t.dx) {
      int k = cov[x]; if (!k) continue; if (t.body >= 0) { k = k * cov2[x] / (SS * 16); if (!k) continue; } if (t.clip & 1) { int w = wet(x, y); if (!w) continue; if (w < 16) k = k * w >> 4; } uint32_t c = t.c[0]; int al = t.a[0];
      if (g) { int q = v >> 8; if (q < 0) q = 0; if (q > 255) q = 255; if (q < 128) { c = lerp(t.c[0], t.c[1], q * 2); al = t.a[0] + (t.a[1] - t.a[0]) * q / 128; } else { c = lerp(t.c[1], t.c[2], (q - 128) * 2); al = t.a[1] + (t.a[2] - t.a[1]) * (q - 128) / 128; } } blend(row[x], c, al * k / (SS * 16)); }
  }
  void glow(const Item& t, int y) { int cx = pt[t.p].x, cy = pt[t.p].y, rx = pt[t.p + 1].x, ry = pt[t.p + 1].y; int32_t dy = (y * 16 + 8 - cy) * 256 / ry; dy = dy * dy >> 8; if (dy >= 256) return; int a = (cx - rx) >> 4, b = (cx + rx) >> 4; if (a < 0) a = 0; if (b >= W) b = W - 1; int32_t inv = 65536 / rx; for (int x = a; x <= b; x++) { int32_t d = (x * 16 + 8 - cx) * inv >> 8; int k = 256 - (d * d >> 8) - dy; if (k <= 0) continue; if ((t.clip & 1) && !wet(x, y)) continue; if (t.clip & 4) { k = k * 2; if (k > 256) k = 256; } else k = k * k >> 8; blend(row[x], t.c[0], t.a[0] * k >> 8); } }
  void ring(const Item& t, int y) {
    int cx = pt[t.p].x, cy = pt[t.p].y, rx = pt[t.p + 1].x, ry = pt[t.p + 1].y, lw = t.gx < 14 ? 14 : t.gx, al = t.gx < 14 ? t.a[0] * t.gx / 14 : t.a[0]; int32_t dy = (y * 16 + 8 - cy) * rx / ry; int o = rx + lw / 2 + 8, i = rx - lw / 2 - 8; int32_t q = (int32_t)o * o - dy * dy; if (q <= 0) return; int xo = isqrt32((uint32_t)q), xi = i > 0 && i * i > dy * dy ? isqrt32((uint32_t)(i * i - dy * dy)) : -1; int a = (cx - xo) >> 4, b = (cx + xo) >> 4;
    for (int x = a < 0 ? 0 : a; x <= b && x < W; x++) { int d = x * 16 + 8 - cx; if (xi > 0 && d > -xi && d < xi) { x = ((cx + xi) >> 4) - 1; if (x < a) x = a; xi = -1; continue; } int r = isqrt32((uint32_t)(d * d + dy * dy)) - rx; if (r < 0) r = -r; int k = lw / 2 + 8 - r; if (k <= 0) continue; if (k > 16) k = 16; if ((t.clip & 1) && !wet(x, y)) continue; blend(row[x], t.c[0], al * k >> 4); }
  }
  uint32_t tint(uint32_t c) const { if (!th) return c; int r = c >> 16, g = c >> 8 & 255, b = c & 255; if (th == 1) return (uint32_t)((r * 3 / 4) << 16 | (g * 3 / 4 + b / 12) << 8 | clampi(b * 3 / 2, 0, 255)); if (th == 2) return (uint32_t)((r * 3 / 4) << 16 | clampi(g * 5 / 4 + 6, 0, 255) << 8 | (b * 3 / 4)); return (uint32_t)(clampi(b * 5 / 6 + r / 2, 0, 255) << 16 | (g * 9 / 20) << 8 | clampi(b * 5 / 4 + 8, 0, 255)); }
  void air(int y) { int t = y * 256 / H; uint32_t c = t < 141 ? lerp(0x020911, 0x05121E, t * 256 / 141) : lerp(0x05121E, 0x091F2E, (t - 141) * 256 / 115); c = tint(c); for (int x = 0; x < W; x++) row[x] = c; grid(y, 0, W, FINE ? 9 : 5); }
  void grid(int y, int, int, int a, bool under = false) { const int g = 24 * W / 480; if (y >= 428 * W / 480) return; if (y && y % g == 0) { for (int x = 0; x < W; x++) if (!under || wet(x, y)) blend(row[x], 0x50C3EB, a); } else for (int x = g; x < W; x += g) if (!under || wet(x, y)) blend(row[x], 0x50C3EB, a); }
  void waterRow(int y) {
    float v = y / K, y0 = yMid - 140 < 0 ? 0 : yMid - 140, t = clf((v - y0) / (480 - y0), 0, 1); uint32_t c; int a; if (t < 0.52f) { int k = (int)(t / 0.52f * 256); c = lerp(0x061E30, 0x0A2A3E, k); a = 199 + (15 * k >> 8); } else { int k = (int)((t - 0.52f) / 0.48f * 256); c = lerp(0x0A2A3E, 0x10384C, k); a = 214 + (10 * k >> 8); } c = tint(c); c = lerp(c, 0x1A6A86, 34);  // 液晶屏比电脑屏暗，水体略提亮
    for (int x = 0; x < W; x++) { int w = wet(x, y); if (w) blend(row[x], c, a * w >> 4); }
    static const float RY[4][4] = {{78, 64, 0.2f, 0.28f}, {186, 88, 1.9f, 0.22f}, {304, 72, 3.6f, 0.25f}, {406, 58, 5.1f, 0.31f}};
    if (v < 420) for (auto& r : RY) { float x0 = r[0] + fsin(time * r[3] + r[2]) * 26, top = surface(x0); if (v < top - 4) continue; float k = (v - top) / (420 - top), al = (0.038f + 0.018f * fsin(time * 0.55f + r[2])) * 2.1f * (1 - k) * 255 * 1.25f; if (al < 1) continue; float l = x0 - r[1] * (0.35f + 0.47f * k) - 26 * k, h = x0 + r[1] * (0.35f + 0.57f * k) - 26 * k; int a0 = (int)(l * K), b0 = (int)(h * K), so = 6 * W / 240; for (int x = a0 < 0 ? 0 : a0; x < b0 && x < W; x++) { if (!wet(x, y)) continue; int e = x - a0 < b0 - x ? x - a0 : b0 - x; blend(row[x], 0x78E8FA, e < so ? (int)al * e / so : (int)al); } }
    grid(y, 0, W, FINE ? 18 : 11, true); float sc = time * 24; sc -= (int)(sc / 415) * 415.0f; float d = v - sc; if (d > -14 && d < 2) { int al = (int)((d + 14) / 16 * 36); for (int x = 0; x < W; x++) if (wet(x, y)) blend(row[x], 0x78E6F5, al); }
  }
  void topRow(int y) { if (y * 16 < syLo - 90 || y * 16 > syHi + 90) return; int m = y * 16 + 8, w1 = (int)(4.2f * K * 8), w2 = (int)(1.7f * K * 8); if (w2 < 9) w2 = 9; int sl = (int)(fabsf_(ftan(angle)) * 6); w1 += sl; w2 += sl; for (int x = 0; x < W; x++) { int s = sy[x]; if (s > sd[x] + 16) continue; int d = m - s; if (d < 0) d = -d; int k = w1 + 8 - d; if (k > 0) blend(row[x], 0x6EE8FA, 107 * (k > 16 ? 16 : k) >> 4); k = w2 + 8 - d; if (k > 0) blend(row[x], 0xDAFAFF, 224 * (k > 16 ? 16 : k) >> 4); } }
  void sandRow(int y) { if (y < 408 * W / 480) return; int m = y * 16 + 16, t = clampi((y * 480 / W - 412) * 256 / 68, 0, 256); uint32_t c = t < 72 ? lerp(0xC8A36C, 0xB08B57, t * 256 / 72) : lerp(0xB08B57, 0x7C5F3A, (t - 72) * 256 / 184); int h = (int)(1.3f * K * 16); for (int x = 0; x < W; x++) { int d = m - sd[x]; if (d <= -h) continue; if (d > 0) blend(row[x], c, d >= 16 ? 256 : d * 16); int e = d - 8 < 0 ? 8 - d : d - 8, k = h + 8 - e; if (k > 0) { bool wt = sd[x] >= sy[x] - 32; blend(row[x], wt ? 0xF2DCA5 : 0xA89272, (wt ? 184 : 133) * (k > 16 ? 16 : k) >> 4); } } }
  void glass(int y) { for (int x = 0; x < W * 45 / 100; x++) { int t = (x * 100 / 45 + y * 100 / 40) * 128 / W; if (t < 128) blend(row[x], 0xFFFFFF, 15 * (128 - t) >> 7); } }
  void hudRow(int y) {
    const int u = W / 240; if (hearts >= 0 && y < 26 * u) for (int i = 0; i < 5; i++) { int cx = (15 + i * 19) * u; static const uint16_t G[9] = {0x18C, 0x3DE, 0x7FF, 0x7FF, 0x7FF, 0x3FE, 0x1FC, 0x0F8, 0x070}; int r = y / u - 9; if (r < 0 || r > 9) continue; uint16_t g = r < 9 ? G[r] : 0x020; for (int k = 0; k < 11 * u; k++) if (g >> (10 - k / u) & 1) { int x = cx - 5 * u + k; blend(row[x], i < hearts ? 0xFF4D7D : 0x3A5565, 235); } }
    if (!hudOn || y < 8 * u || y >= 23 * u) return; static const uint16_t F[] = {0x7B6F, 0x2C97, 0x73E7, 0x73CF, 0x5BC9, 0x79CF, 0x79EF, 0x7249, 0x7BEF, 0x7BCF, 0x01C0}; char s[12]; int n = 0; bool neg = hud < 0; uint32_t v = neg ? 0u - (uint32_t)hud : (uint32_t)hud; do { s[n++] = (char)(v % 10); v /= 10; } while (v && n < 10); if (neg) s[n++] = 10;
    int r = (y / u - 8) / 3; for (int k = 0; k < n; k++) { uint16_t g = F[(int)s[n - 1 - k]]; int x0 = (232 - n * 12 + k * 12) * u; for (int c = 0; c < 3; c++) if (g >> (14 - r * 3 - c) & 1) for (int x = x0 + c * 3 * u; x < x0 + (c * 3 + 3) * u; x++) blend(row[x], 0xD7F5FF, 240); }
  }
};
}  // namespace mm
`,K=`## main.cpp | 总指挥 | 开机、认元件、存作品、听电脑的话、一圈圈地转，都在这里。逐句解读。
@@ 开头：借工具、起名字
> /*
星号之间是写给人看的说明，芯片不看。这里写着：这个固件烧录一次就行，积木作品以后通过 USB 单独送进来。
> #include <Arduino.h>
include 是“把别人写好的工具借来用”。Arduino.h 提供最常用的动作，比如让针脚通电、读按键、等一会儿。
> #include <new>
申请一大块内存时用，鱼缸画面需要它。
> #include <SPI.h>
SPI 是彩屏用的高速线路；下一行的 Wire 是 I2C，小 OLED 屏和多数传感器用它，只要两根信号线。
> #include <driver/i2s.h>
I2S 是专门传声音的线路，麦克风和功放用它。
> #include <esp_partition.h>
读写板子里的存储空间（Flash）。作品就存在那里，断电也不丢。
> #include <mbedtls/base64.h>
base64 是一种写法，把任意数据变成普通字母和数字，方便一行一行地发送。
> #include "vm.h"
带引号的是我们自己写的文件：积木虚拟机、鱼缸、舵机动作、学习、联网、作品架、表情。最后的 VL53L0X 是激光测距模块的开源驱动。
> #define FW_VERSION
给“FW_VERSION”起个名字，代表版本号 2.1.0。网页连接板子时会问它，版本旧了就提示升级。
> #if CONFIG_IDF_TARGET_ESP32C3
同一份源码要给三种芯片用。编译时看是哪种芯片，只留下对应的几行：芯片叫什么名字，BOOT 键接在几号针脚。C3 是 9 号，另外两种是 0 号。
> enum Type
给 17 种元件编号：1 小灯、2 彩灯、3 按键、4 蜂鸣器、5 震动、6 OLED 屏、7 彩屏、8 麦克风、9 功放、10 开关类、11 模拟量、12 舵机、13 温湿度、14 超声波、15 舵机板、16 姿态、17 激光测距。作品里只写编号，省地方。
> #if CONFIG_IDF_TARGET_ESP32C3
一个作品最大能有多大。C3 内存小，留 20KB；其他芯片 32KB。小怪兽这样的作品只有几百字节到一两千字节。
> static uint8_t* prog
prog 指向内存里放作品的地方，progLen 是它的长度。
> static mm::Vm vm;
造一台“积木虚拟机”，名字叫 vm。积木程序就由它一条一条地执行。
> typedef mm::Tank
规定鱼缸画面的大小是 240×240 的彩屏。
> static Tank* tank
鱼缸很占内存，所以先不造，作品真的用到鱼缸时再造。
> static mm::Motion motion;
各种本领各造一份：motion 舵机动作，gest 认手势，rl 试错学习，habit 记习惯，tune 微调步子，net 联网，tof 激光测距。
> static mm::Hal& board_();
先打个招呼：后面会有一个“硬件层”，前面的代码就可以先提到它。
> static bool running
三个开关。running：作品在不在运行；traceOn：要不要把每个动作报给电脑（调试用）；liveOn：要不要不停地报传感器读数。
@@ 和电脑说话
> #if CONFIG_IDF_TARGET_ESP32C3
C3 有两条路能和电脑说话：自带的 USB 和传统串口。两条都听、都回答。
> static Stream* ports[] = {&Serial};
其他芯片只有一条。
> static void say(
say 是“对电脑说一句话”。先把内容拼好，再从每条路发出去。开头加 @，网页看到 @ 就知道是板子在回答，别的杂乱文字一律不理。
@@ 屏幕：怎样画出表情
> struct Screen {
Screen 是“屏幕”这样东西的全部本领。fb 是画布，每个点只占 1 位，亮或不亮；w、h 是宽和高；dirty 表示“画布改过了，还没送到屏幕”；ok 表示屏幕找到了；tft 表示是不是彩屏。
> uint16_t fg
彩屏现在用哪两种颜色：画的颜色和背景颜色。换表情风格时会变。
> void px(
点亮或熄灭一个点。先检查有没有画到外面，再算出它在第几个字节的第几位，只改那一位。所有图案最后都靠它画出来。
> bool get(
反过来，看某个点是亮还是灭。
> void rect(
画实心长方形：一行一行、一个点一个点地填。
> void disc(
画实心圆：离圆心的距离不超过半径的点，都点亮。表情的眼睛就是它画的。
> void cmd(
给 OLED 屏发一条命令：叫它的地址，说“下面是命令”，发命令，结束。
> void tcmd(
给彩屏发命令。cs 拉低表示“在叫你”；dc 拉低表示“这是命令”，拉高表示“这是数据”；发完再把 cs 放开。
> bool beginOled(
准备 OLED 屏。大小 128×64；有一种 1.3 寸的屏要错开 2 列，所以有 colOff。
> Wire.begin(
用作品里写的两个针脚打开 I2C，速度 400000。叫不应时最多等 30 毫秒，不会卡住。
> ok = false;
先当作没找到屏。
> for (uint8_t a : {0x3C, 0x3D})
OLED 的“门牌号”可能是 3C 或 3D，两个都敲一敲，谁答应就是谁。都不答应，自检就会说屏幕没反应。
> if (ok) for (uint8_t c :
找到了，就把厂家规定的一串开机命令发过去：先关屏，设好亮度、扫描方向、供电方式，最后 AF 是打开。
> clear(); return ok;
清空画布，并告诉别人屏幕找没找到。
> bool beginTft(
准备 1.54 寸彩屏。后面的注释是六根信号线的顺序。
> tft = true;
画布用 120×120，显示时每个点放大成 2×2，正好铺满 240×240，又省内存。
> if (cs >= 0)
接了 CS 线就先拉高，表示“现在没叫你”。有的彩屏没有这根线，编号是负数，就跳过。
> pinMode(dc
DC 线设为输出；接了背光线就点亮背光。
> if (d.pin[4] >= 0)
复位：拉低 20 毫秒再拉高，相当于给屏幕按了一下重启，再等它醒来。
> if (spiOn)
以前已经打开过 SPI，就先还回去，否则再次打开会一直等。
> SPI.begin(
用作品写的针脚打开 SPI，速度每秒 2700 万位。
> tcmd(0x01);
三条命令：软件复位、等 120 毫秒、唤醒。
> uint8_t cm
设颜色格式为 16 位色、显示方向、颜色反转（这种屏必须开，否则颜色是反的），最后 29 是开始显示。
> ok = true; clear(); return true;
彩屏不会回答，所以没法自动知道它在不在，只能当作好的，自检时请你用眼睛看。
> /** 鱼缸：
鱼缸的画面太大，内存放不下一整张，所以一次画一条。
> void tankStep()
不是彩屏、屏没好、没有鱼缸，就直接离开。y 记着画到第几行。
> if (!tankFast)
第一次画鱼缸时把 SPI 提到每秒 4000 万位，鱼游得更顺。
> if (y >= Tank::H)
一整屏画完了：离上一帧不到 40 毫秒就先等等；时间到了让鱼往前游一步，再从第 0 行开始。一秒最多 25 帧。
> tank->band(
算出 24 行的颜色，告诉屏幕“我要画第几行到第几行”，把颜色送过去，再把行号往下移。
> uint32_t frames
数一共画了多少帧，用来检查流不流畅。
> void clear()
清屏：关掉鱼缸，画布全部变成 0（不亮），颜色变回原来的，标记“改过了”。
> void image(
画一张小图片，积木里的文字就是这样显示的：浏览器先把字画成点，板子只管照着点亮，所以板子里不用装汉字字库。
> if (tank && tank->on) clear();
正在显示鱼缸，就先清掉。
> int y0 = line * 16;
一行字高 16 个点。先擦掉这一行原来的内容，再算出左边留多少，让图片居中。
> for (int y = 0; y < m.h; y++)
一个点一个点地看图片，该亮的就点亮。
> dirty = true;
标记“画布改过了”，等会儿会送到屏幕。
> void clock(
画时钟。取现在的时间，加 8 小时变成北京时间；F 是 0 到 9 和冒号的点阵；还没对上时间就显示 00:00。
> int y0 = line * 16; rect(0, y0, w, 16, false); int x0 = (w - 57)
擦掉这一行，再把“时时:分分”五个字符逐个画出来，每个小点放大成 3×3。
> void number(
画数字。先把数变成文字，算好居中的位置。长按 BOOT 换作品时屏幕上出现的数字，也是它画的。
> static const uint16_t F[]
0 到 9 和负号的样子，每个数字是 3 列 5 行的小点阵，压缩成一个数。
> if (tank && tank->on) clear(); char s[14];
鱼缸在显示就先清掉，把数变成一串字符，擦掉这一行。
> for (int k = 0; k < n; k++)
一个数字一个数字地画，每个小点放大成 3×3。
> dirty = true;
标记改过了。
> void bar(
画进度条：先画一个亮的长框，再挖空中间，最后按百分比填亮一段。
> /** 表情编号
画表情，就是小怪兽的脸！一个编号里藏着两件事：哪种风格，第几个表情。
> void face(
先拿到编号。
> int look = v >> 4;
除以 16 的商是风格（0 圆眼睛、1 机器人、2 小猫、3 像素、4 独眼怪），余数是第几个表情。不认识的风格当作圆眼睛。
> clear(); fg =
先清屏，换上这种风格的颜色（只对彩屏有用），再请 faces.h 当场画出来。
> void flush()
把画布送到屏幕。没改过就不送，省时间。
> if (!tft) {
OLED：屏幕分 8 页，每页 8 行高。
> for (int pg = 0;
一页一页地来。
> cmd(0xB0
告诉屏幕“现在送第几页，从第几列开始”。
> for (int x = 0; x < 128; x += 16)
每次送 16 列。这种屏一个字节管竖着的 8 个点，所以要先把横排的画布转成竖排。
> uint8_t r[4]
彩屏：告诉它我要画整个 240×240。
> digitalWrite(dc, LOW); SPI.write(0x2C);
发“开始送颜色”的命令，再准备一行的颜色。
> for (int y = 0; y < 120; y++)
每个点送两遍，每一行也送两遍，就放大成 2×2。亮的点用 fg 颜色，不亮的用 bg 颜色。
> if (cs >= 0) digitalWrite(cs, HIGH);
送完了，放开屏幕。
> static Screen screen;
造出真正的屏幕，名字叫 screen。
@@ 每个元件的小本子
> struct State {
每个元件一个小本子：准备好没有、现在开还是关、什么时候该关、按键上次的样子、最近的读数和读数的时间。
> static State st[
最多 12 个元件，就是 12 个小本子。
> static bool micOn
麦克风和功放有没有打开，各用哪一路 I2S。
> static void outPin(
让一个针脚通电或断电；编号是负数表示没接，不动。
> static void setOut(
打开或关闭小灯、蜂鸣器、震动马达。马达用 analogWrite（可以调力度）。flags 的第 1 位表示“反着来”：C3 板上的蓝灯就是给低电平才亮。
> // 核心自带的
说明为什么自己写彩灯驱动：自带的那个只能管一个针脚。
> static void pixel(
让一颗彩灯变色。后面三个数是红、绿、蓝各多亮。
> #ifndef MM_QEMU
在电脑的模拟器里没有彩灯硬件，就跳过这一段。
> static struct { int8_t pin;
准备两路信号发生器和 24 个信号位。
> int k = ch[0].pin
挑一路来用：这个针脚用过哪路就还用哪路。
> if (ch[k].pin != pin)
针脚变了就重新设置，每一格信号长 100 纳秒。
> if (!ch[k].tx) return;
没申请到就算了，不让程序出错。
> uint32_t c = (uint32_t)g << 16
把颜色按绿、红、蓝的顺序拼成 24 位，彩灯就认这个顺序。
> for (int i = 0; i < 24; i++) { bool one
每一位都用“高电平长一点还是短一点”来表示 1 和 0。
> rmtWriteBlocking(
把 24 位一口气发出去。
> static void rgb(
改变彩灯颜色。先除以 5，不然太刺眼；同款板子的灯可能在两个不同针脚，两个都发。
@@ 麦克风和喇叭
> static void micBegin(
打开麦克风：每秒采样 16000 次，每次 32 位，只用左声道。
> c.communication_format
声音的格式和缓冲区大小。
> i2s_pin_config_t p = {}; p.mck
告诉它三根线各接几号针脚。
> micOn = i2s_driver_install(
启动驱动，成功才算打开。
> static bool micAlive
有没有真的听到过声音。自检靠它判断麦克风接好没有。
> static void micPoll(
听一小段声音，算出音量。没有新数据就马上回来，不等。
> static int32_t buf[256];
准备 256 个格子，把声音数据读进来。
> n /= 4;
先算平均值，再找离平均值最远的那个数 pk，它就是这一小段里最响的地方。
> if (pk > 0)
只要有起伏，说明麦克风是活的。
> int32_t v = pk < 40
换成 0 到 100 的音量。耳朵对声音的感觉是“翻倍才觉得大一点”，所以用对数。变大时立刻跟上，变小时慢慢降。
> static void ampBegin(
打开功放，准备放声音，每秒 16000 个点。
> c.communication_format
设置格式，没声音时自动送静音。
> i2s_pin_config_t p = {}; p.mck
三根线的针脚。
> ampOn = i2s_driver_install(
启动，成功才算打开。
> static uint32_t toneFreq
现在放的音有多高、放到什么时候为止、波形走到哪里。
> static void ampPoll()
没开功放或没有音要放，就离开。
> if (!ampOn || !toneFreq) return;
时间到了就停。
> static int16_t b[256];
算出一小段正弦波（最纯净的“嘀”声），左右声道一样。
> size_t n; for (int k = 0; k < 3; k++)
把这段波形送给功放，送不进去就下次再送。
@@ 读传感器，管舵机
> static bool ahtRead(
读温湿度：给 38 号地址的传感器发“测一次”，等 80 毫秒。
> if (Wire.requestFrom(0x38, 6)
收回 6 个字节，少了或还没测完就算失败。
> st[d].hum =
按说明书的公式，把这些字节换成湿度百分比和摄氏度，并记下时间。
> static int pcaDev
记住舵机板、姿态、激光测距各是第几个元件，-1 表示没有。
> static bool i2cPut(
往 I2C 元件的某个格子里写一个数，很多元件都这样设置。
> static bool pcaBegin()
叫醒 16 路舵机板，设成每秒 50 次信号，舵机就听这个节拍。
> static void pcaOut(
让第几路输出多长的信号，信号长短决定舵机转到几度；负数是不输出，舵机会放松。
> static void pcaRelax()
16 路全部放松，停下来时用，免得舵机一直使劲发热。
> static void pcaPoll()
每 20 毫秒问一次动作引擎“现在该在几度”，有变化才发给舵机板。
> struct Imu {
姿态模块的小本子：三个方向的加速度、左右歪多少、前后歪多少、摇得多厉害、是不是倒了。
> static bool imuRead()
读一次姿态：从 3B 号格子开始收 6 个字节，正好是三个方向的加速度。
> Wire.beginTransmission(0x68);
68 是它的门牌号。收到的数换算成“毫重力”，平放时上下方向约 1000。
> float r = atan2f(
用重力的方向算出歪了几度，再和上次的结果调和一下，读数就不乱跳。
> int m = abs(
合力和 1000 差得越多，说明摇得越厉害。歪过 55 度并保持一会儿，就算倒了。
> static bool imuBegin()
叫醒姿态模块，设好量程和滤波。
> static int recording
正在录动作的剩余次数，以及上次认出的手势。
> static void imuPoll()
每 20 毫秒读一次姿态，交给手势识别。
> static uint32_t at = 0; if (imuDev < 0
没接、没好、时间没到，都先离开。
> if (recording &&
在训练台录动作时，录满 1 秒就把 8 个特征报给网页。
> static int same = 0
平时每 0.2 秒认一次手势，连着两次认成同一个才算数，防止看错。
> static int tofMm()
激光测距，返回毫米数；太远或没测到返回 -1。40 毫秒内再问，就用刚才的结果。
> static int tofAvg()
连测三次取平均，更准，给学爬的机器人打分用。
> static void servoOut(
直接接在板子上的舵机：0 到 180 度对应 0.5 到 2.5 毫秒的信号。
@@ 记住学到的东西
> static void keep(
把一段数据存进板子的小抽屉（NVS），断电不丢。k 是抽屉里的标签。
> static void recall()
开机时取回来：学爬的打分表、习惯、最好的步子。大小对不上就不要，防止读到坏数据。
> static void keepTune()
把最好的步子存起来。
> static void rlRow(
把打分表的一行报给网页，网页画成彩色格子。
> static int rlMm
上一次离墙多远。
> static uint32_t rlTry(
学爬的机器人试一步。
> if (rl.action >= 0)
先给上一步打分：离墙近了多少毫米。变化太大多半是测错，太小当作没动。每 50 步存一次。
> rl.choose(
再挑下一个动作，转动两个舵机，等 260 毫秒再看结果。
@@ 关掉一切，准备元件
> static void allOff()
全部停下：鱼缸、舵机、联网口令。
> if (tank) tank->on = false;
先停这些大家伙。
> for (int d = 0; d < vm.nDev; d++) switch
再把每个小灯、蜂鸣器、马达关掉，彩灯变黑。
> toneFreq = 0;
喇叭也停。
> static void setupDevices()
照作品里的元件表，把每个元件准备好。
> if (micOn)
先把上一个作品开着的麦克风还回去。
> if (ampOn)
功放也还回去。
> screen.ok = false;
所有记录清零，随机数换个新种子，再取回学到的东西。
> for (int d = 0; d < vm.nDev; d++) {
一个一个元件来。
> const mm::Device& v = vm.dev[d]; st[d] = State();
v 是这个元件的资料（类型、针脚），小本子换新的。
> switch (v.type) {
看它是哪一类，各用各的办法。
> case T_LED:
小灯、蜂鸣器、马达：针脚设为输出，先关着。
> case T_RGB:
彩灯：先不亮。
> case T_BUTTON:
按键：设为输入，并给一个默认电平，没按时不会乱跳。
> case T_DIN:
开关类模块：设为输入。倾斜模块要先看 15 次，把开机时的样子当作“放平”。
> case T_OLED:
屏幕、麦克风、功放，交给前面写好的本领。
> case T_SERVO:
舵机：占一路信号发生器，先转到中间 90 度。最多两个。
> case T_PCA:
舵机板、姿态、激光测距都走 I2C：打开线路，叫醒它，记下叫不叫得应。
> case T_AHT:
温湿度：只要打开 I2C 线路。光线、土壤这类模拟量不用准备，要用时直接读。
> case T_SONAR:
超声波：Trig 是输出，Echo 是输入。
@@ 动作表：积木说的话，硬件怎么做
> struct Board : mm::Hal {
虚拟机只会说“对几号元件做几号动作”。Board 把这些编号翻译成真正的动作。
> uint32_t now()
现在是开机后的第几毫秒。
> int32_t random(
给一个范围，随机选一个数。
> uint32_t act(
做一个动作。d 是几号元件，fn 是几号动作，a 是参数。返回的数是“请等多少毫秒再做下一步”。
> if (traceOn)
开了调试就把每个动作报出来。
> const mm::Device& v = vm.dev[d < vm.nDev
找到这个元件的资料，编号不对就用第 0 个，不会读到外面去。
> switch (fn) {
看是几号动作。
> case 0:
0 号：打开或关闭。
> case 1:
1 号：反过来，开的变关，关的变开。
> case 2:
2 号：彩灯变颜色。
> case 3:
3 号：开一会儿自动关。小怪兽的“震动 0.5 秒”就是它：打开马达，记下 500 毫秒后要关，并让程序等 500 毫秒。
> case 4:
4 号：按百分比调强弱。
> case 5:
5 号：清空屏幕。
> case 6:
6 号：显示第几张文字图片。
> case 7:
7 号显示数字，8 号显示表情，9 号显示进度条。小怪兽每次变脸就是 8 号动作。
> case 10:
10 号：放一个音，多高、多久。
> case 11:
11 号：舵机转到几度。
> case 32:
32 号：放一个鱼缸。第一次用时才申请内存，不够就告诉网页“内存不够”，不会死机。
> case 39:
39 到 44 号管舵机板：马上转、慢慢转、摆姿势、走几步、校准中位、步子大小。
> case 45:
45 号：把一个数报给网页画曲线。
> case 46:
46 连 WiFi，47 查天气，48 显示时钟。
> case 49:
49 到 51 号管学爬：忘掉重学、试一步、前进方向反过来。
> case 52:
52、53 号管微调步子：换一组步子试，按得分决定要不要留下。
> case 54:
54 夸一夸或批评，55 忘掉习惯。
> case 56:
56 四条腿一起摆，58 动作要不要柔和。
> if (tank) switch (fn) {
剩下这些只对鱼缸有用。
> case 33:
加鱼、游速、喂食、倾斜。
> case 37:
心情、爱心、显示数字、召唤鱼群、吓散、加水。
> return 0;
不认识的动作什么也不做。
> int32_t read(
读一个数。积木里的“温度”“距离”“音量”都走这里。
> switch (fn) {
先看不用指定元件的那些。
> case 22:
鱼吃了几粒、还剩几粒、水有多满。
> case 24:
歪了几度、倒没倒、摇得多厉害、连没连上网、离墙多远、试了几步。
> case 64:
现在几点几分、几月几号、星期几。没对上时间就返回 0。
> case 65:
天气的温度、湿度、有没有雨；按习惯挑一个；上次的手势；一共爬了多远。
> case 69:
最好的步子是什么样；小智接上没有。
> if (d >= vm.nDev) return 0;
再看接在针脚上的元件，编号不对就返回 0。
> switch (v.type) {
按元件种类来读。
> case T_BUTTON:
按键和开关：读电平，再按“反着来”的标记换成按了没按。
> case T_ADC:
模拟量：0 到 4095 换成 0 到 100。
> case T_MIC:
音量：直接用小本子上最新的。
> case T_AHT:
温湿度：超过 1.5 秒才重新测，避免太频繁。
> case T_SONAR:
超声波：发一小声，数回声要多少微秒，除以 58 就是厘米。收不到算 400。
> case T_IMU:
姿态、测距、舵机板：返回最常用的那个数。
> default:
其他元件返回现在开着还是关着。
> static Board board;
造出这个硬件层。
> static int32_t peek(
一个小帮手：不带参数地读一下。
@@ 存作品：5 个位置
> static const esp_partition_t* store()
找到板子里专门放作品的那块存储区，大约 900KB。
> struct BoardFlash : mm::Flash {
把“读、写、擦”三个动作接到真正的 Flash 上，作品架（slots.h）只管说要存哪里。
> bool read(uint32_t at
读：从哪里开始，读多少，放到哪。
> bool write(uint32_t at
写。Flash 写之前必须先擦。
> bool erase(uint32_t at
擦，一次至少擦 4KB。
> static BoardFlash flash;
造出作品架。cur 是现在用的第几个位置，从 0 数起。
> static void keepCur()
把“现在用第几个”记下来，断电后还能接着用。
> static void recallCur()
开机时取回来。
> static bool loadProg()
从现在的位置把作品读进内存，读到了返回真。
> static void startVm()
开始运行：把小智能听懂的话登记好，连上接入点，让虚拟机从“当开始”积木跑起来。
> static int begin(
换上内存里的作品：先停下、关掉一切，再检查作品有没有坏，准备元件，最后运行。返回 0 表示一切正常。
@@ 长按 BOOT 换作品
> // ---------- 换作品
这一段是 2.1 版新加的。
> /** 彩屏作品把 BOOT
C3 针脚少，彩屏作品把 BOOT 的针脚也用来接屏幕，运行时就不能当按键。
> static bool bootTaken()
检查每个元件的每个针脚，有没有谁占用了 BOOT。
> static bool bootDown()
按下时针脚是低电平。
> /** 记住新位置再重启
为什么要重启？因为两个作品用的元件可能完全不同，重启最干净。
> static void restartTo(
换到第 i 个：先停下。
> running = false; vm.stop(); cur = i; keepCur();
把新位置记下来，这样重启以后就会运行它。
> if (!bootTaken())
等你松开手，最多等 10 秒。
> delay(80); ESP.restart();
重启，一两秒后新作品就跑起来了。
> static void switchNext()
换到下一个有作品的位置。
> int to = slots.next(cur);
只有一个作品时，长按什么也不会发生。
> running = false; vm.stop(); allOff(); say("SWITCH
停下现在的作品，也告诉电脑一声。
> if (screen.ok)
屏幕上显示新作品是第几个。
> for (int d = 0; d < vm.nDev; d++) if (vm.dev[d].type == T_LED)
没有屏幕也能看出来：小灯闪几下，就是第几个。
> restartTo(to);
重启，运行新作品。
> static void bootPoll(
每一圈都看看 BOOT 键。
> static uint32_t since
since 是从什么时候开始按的；armed 表示“之前松开过”，防止一直按着就不停地换。
> if (!bootDown())
没按就清零；按住超过 2000 毫秒就换。短按不受影响，还是作品自己的玩法。
> /** BOOT 针脚被屏幕占用
彩屏作品的办法：启动前留 1.5 秒，这时屏幕还没开始用那个针脚。
> static void bootWindow()
没有被占用，或者只有一个作品，就不用等。
> if (!bootTaken() ||
直接离开，开机不会变慢。
> pinMode(BOOT_PIN, INPUT_PULLUP);
先把它当按键用。
> for (uint32_t t = millis(); millis() - t < 1500;
1.5 秒里按一下 BOOT，就换到下一个。
@@ 自检：逐个检查元件
> // ---------- 自检
机器能判断的自己判断，要看要听的请人来回答。
> static void selfTest()
网页上点“逐个检查元件”，就会运行这一段。
> running = false; vm.stop(); allOff(); setupDevices();
先停下作品，把元件重新准备一遍。
> for (int d = 0; d < vm.nDev; d++) {
一个一个检查。
> const mm::Device& v = vm.dev[d]; const char* r = "ask";
r 是结论，先假定要问人；val 是读数。
> switch (v.type) {
不同元件不同查法。
> case T_LED:
小灯闪三下。
> case T_RGB:
彩灯依次变红、绿、蓝。
> case T_BUZZER:
蜂鸣器响 0.25 秒。
> case T_VIB:
马达抖 0.5 秒，然后网页问你“感觉到震动了吗”。
> case T_OLED:
OLED 会答应，所以板子自己知道好坏；再画一个笑脸。
> case T_TFT:
彩屏不会答应，画个笑脸请你看。
> case T_MIC:
听 0.6 秒，有起伏就是好的。
> case T_AMP:
喇叭放 0.5 秒的音。
> case T_AHT:
温湿度能读到数就是好的。
> case T_SONAR:
超声波小于 400 厘米就是收到了回声。
> case T_BUTTON:
按键：请你按一下。
> case T_SERVO:
舵机转到 60、120，再回 90 度。
> case T_PCA:
舵机板前 4 路轮流摆一摆。
> case T_IMU:
姿态、测距能读到就是好的。
> default:
其他元件只报读数，请你碰一碰看有没有变化。
> say("T %d
把这个元件的结论报给网页，就是“T 第几个 结论 读数”。
> say("TDONE
全部查完。
@@ 听电脑的命令
> static size_t upLen
正在接收的作品，已经收到多少字节。
> static void hello()
自我介绍：版本、芯片、有没有作品、作品的校验码。
> /** 每个有作品的位置报一行
网页上“板子里的作品”那张表，就是从这里来的。
> static void listSlots()
把作品架列一遍。
> for (int i = 0; i < mm::Slots::N; i++) {
看 5 个位置。
> size_t size = slots.size(i)
空的跳过。
> char name[
取出名字，以及接了哪些元件。网页用元件表判断两个作品的接线是不是一样。
> if (name[0])
名字转成 base64，中文也能安全地发送。
> if (k)
元件表也转一下。
> say("P %d
报一行。
> say("LIST
最后说现在用的是第几个，一共几个位置。
> static int slotArg(
把命令里的“第几个”变成从 0 数起的编号，不合理就返回 -1。
> static void command(
网页每发来一行，就到这里看是什么命令。
> if (!strcmp(s, "PING"))
PING：“你在吗？”回答自我介绍。
> else if (!strncmp(s, "L0"
L0：要传新作品了。停下旧的，从 0 开始收。
> else if (!strncmp(s, "L+"
L+：收一小段，接在后面，并回答收到多少。网页等到回答才发下一段，所以不会丢。
> else if (!strncmp(s, "L!"
L!：传完了。
> int to = s[2] ?
看要存到第几个位置；没写就存回现在的位置。
> if (s[2]) {
取出作品的名字。
> progLen = upLen;
先检查作品有没有坏、准备好元件，没问题才存进 Flash 并开始运行。坏的作品不会把原来的盖掉。
> else if (!strcmp(s, "LIST"))
LIST：列出作品架。
> else if (!strncmp(s, "USE "
USE 3：换到第 3 个作品，板子会重启。
> else if (!strncmp(s, "DEL "
DEL 3：删掉第 3 个。正在运行的就先停下。
> else if (!strcmp(s, "RUN"))
RUN 从头运行，STOP 停下，TEST 自检。
> else if (!strncmp(s, "TRACE"
TRACE 开关调试；LIVE 开关传感器读数。
> else if (!strcmp(s, "SAMPLE"))
SAMPLE：训练台要录一个动作，共录 50 次，每次隔 20 毫秒，正好 1 秒。
> else if (!strncmp(s, "WIFI "
WIFI：收到网络名字和密码，存进板子。用完马上把内存里的密码擦掉。
> else if (!strncmp(s, "MCP "
MCP：收到小智接入点，必须是加密的 wss:// 地址才接受。
> else if (!strcmp(s, "FORGET"))
FORGET 清除密码；MEM 报内存；NET 报联网状态。
> else if (*s) say("E command");
不认识的命令，回答“听不懂”。
> static void pollPorts()
看看电脑有没有说话。
> static char line[2][1200];
两条路各准备一行的位置，最长 1200 个字。
> for (Stream* p : ports) {
两条路都看。
> while (p->available())
一个字一个字地收，收到换行就是一句完整的命令。太长的整句丢掉，不会撑坏内存。
> i++;
换下一条路。
@@ 开机时做一次：setup
> void setup() {
通电后，芯片先运行它自己的启动程序，然后就到这里。只做一次。
> Serial.setRxBufferSize(4096);
准备大一点的收信箱，传作品时不会塞满。
> #if CONFIG_IDF_TARGET_ESP32C3
C3 的 USB 另外要一个发信箱。
> Serial.begin(115200);
打开和电脑说话的通道，每秒 115200 位。
> #if CONFIG_IDF_TARGET_ESP32C3
C3 还要处理两件事：电脑不听时别卡住；第二条路也打开。
> Wire.setBufferSize(64);
I2C 缓冲区改小省内存，再给作品留出一块内存，等 0.2 秒让电压稳住。
> esp_reset_reason_t why
问芯片：“你刚才为什么重启？”如果是程序出错，这次就先不运行作品，免得一直反复出错。
> bool brown
如果是电不够，也记下来，等会儿提醒你换 USB 口。
> pinMode(BOOT_PIN, INPUT_PULLUP); recallCur();
BOOT 设成按键，并想起上次用的是第几个作品。
> for (int k = 0; k < mm::Slots::N; k++) {
找一个能用的作品，最多试 5 个。
> if (loadProg())
读出来，检查没坏，给彩屏作品留换作品的时间，然后运行。
> int to = slots.next(cur);
空的或坏的，就看下一个。
> hello(); if (crashed)
向电脑自我介绍；刚才出过错或电不够，也说一声。
@@ 一圈一圈地转：loop
> void loop() {
setup 做完以后，loop 会一直重复，每秒几百圈。板子的“生命”就在这里。
> pollPorts(); uint32_t now
先听电脑有没有命令，再看有没有人长按 BOOT。
> for (int d = 0; d < vm.nDev; d++) {
照看每个元件。
> if (!st[d].ready) continue;
没准备好的跳过。
> if (st[d].off &&
到时间该关的就关掉。“震动 0.5 秒”就是在这里停下来的。
> if (v.type == T_BUTTON ||
看按键有没有变化。变化后 25 毫秒内的抖动不算。按下和松开都会告诉虚拟机，于是“当 BOOT 按下”的积木就会启动。
> if (v.type == T_MIC)
听声音，把音量告诉虚拟机，“当声音大于”就靠它。
> imuPoll(); pcaPoll();
看姿态，动舵机；小智说了口令，就启动对应的积木。
> if (running) vm.step(board);
最重要的一句：让虚拟机把积木往前执行一点点。然后画一条鱼缸。
> ampPoll();
送声音；每 40 毫秒把画布送到屏幕一次。
> static uint32_t lv = 0;
网页要看读数时，每 0.25 秒报一次。
> delay(1);
歇 1 毫秒，再转下一圈。
`,Y=`## vm.h | 积木虚拟机 | 把积木变成的一串数字，一条一条地做出来。它是工坊系统的核心，不碰任何硬件。
> /*
为什么要有虚拟机？因为芯片只懂机器码，改一次就要重新编译。有了它，孩子改积木只需要送一小段数据，几秒就好。
> enum Op
每种最小的命令有一个编号：停止、放一个数、取变量、存变量、加减乘除、比大小、随机数、跳到别处、等待，还有最重要的 DEV“对元件做动作”。
> enum Evt
什么事情能让一段积木开始：开机、按下、声音大、松开、小智口令、认出手势。
> static const uint8_t SYS
联网、鱼缸、学习不占针脚，用 F0 代替元件编号。
> struct Device
一个元件用 8 个字节记：类型、标记、最多 6 个针脚。图片用宽、高和点阵记。
> struct Hal {
硬件层的“合同”：只要会报时间、给随机数、做动作、读数，虚拟机就能在上面运行。所以板子和电脑测试能用同一份代码。
> static const int MAX_DEV
上限：12 个元件、48 张图、48 个变量、16 段积木、80 个例子。有上限，坏数据就撑不爆内存。
> inline int argcOf(
每种动作要几个参数，例如“显示表情”要 1 个，“显示数字”要 2 个。
> inline bool isRead(
分清哪些编号是“做动作”，哪些是“读数”。
> inline uint16_t crc16(
算校验码。作品里哪怕错了一个字，算出来的数就对不上，板子就不会运行它。
> class Vm {
虚拟机里有什么：元件表、图片表、小智口令、教过的例子。
> int load(
打开一个作品。开头必须是 MMP2，长度和校验都要对。
> const uint8_t *p = b + 6
依次读出元件表、图片、变量个数。left 每次都问“剩下的够不够”，不够就拒绝。
> if (!left(2)) return 6;
读出每一段积木：什么事情启动它、从第几条命令开始。
> codeLen = p[0]
读出全部命令。
> uint8_t ns = 0
最后读小智口令和教过的例子，都没问题才算装好。
> void start(
开始运行：变量清零，启动所有“当开始”的积木。
> void stop()
所有积木都停下。
> void event(
有事情发生时，找到对应的积木启动它。声音类的要等上一次做完才能再启动，一次拍手就只算一次。
> /** 每次主循环调用
每段积木轮流做一点点，遇到“等待”就让给别人，所以几段积木看起来像同时在跑。
> bool idle()
看是不是所有积木都做完了。
> struct Script
每段积木的记录：脚本放在哪里；做到第几条了、手里拿着哪些数、什么时候醒来。
> void launch(
让某一段从头开始。
> void run(
真正执行。need 检查还有没有命令，pop 拿走最上面的数，push 放上一个数，像一摞盘子。
> for (int guard = 0;
一次最多做 2000 条，防止一段积木霸占板子。
> case HALT:
停止；放一个小的数；放一个大的数。
> case LOADV:
取出变量或存进变量。小怪兽的“心情”就是一个变量。
> case ADD:
拿两个数，算完放回去。除以 0 得 0，不会死机。
> case NOT:
反过来；在两个数之间随机选一个。
> case JMP:
跳到别处。“如果”“重复”“一直”全靠跳转。往回跳时休息一下，让别的积木也有机会。
> case WAIT:
等待：记下什么时候醒来，然后让给别人。等待时板子并没有停，还在照看按键和屏幕。
> case TIMER:
计时器：看过了多久，或者重新计时。
> case DEV: {
对元件做动作：拿出参数，交给硬件层。要等的动作（例如震动 0.5 秒）就记下醒来的时间。
> default:
不认识的命令，这段积木就停下，不乱来。
> t.wake = h.now();
做满 2000 条，先歇一歇，下一圈接着做。

## slots.h | 作品架 | 一块板子放 5 个作品，就是这个小文件管的。
> /*
五个位置，每个 36KB：32KB 放作品，4KB 放名字。第 1 个位置就是老版本存作品的地方，所以升级后作品还在。
> struct Flash {
只要会“读、写、擦”，就能当作品架。板子上是真的 Flash，电脑测试时用一块内存假装。
> class Slots {
一共 5 个位置，名字最长 48 字节，大约 16 个汉字。
> size_t size(
看某个位置有没有作品：开头是 MMP2，长度也合理，才算有。
> uint16_t crc(
取出作品末尾的校验码，网页用它认出“是不是同一个作品”。
> size_t load(
把作品读进内存。
> void name(
取出名字。老版本存的作品没有名字，就返回空的。
> int devices(
取出元件表，用来比较两个作品的接线。
> bool save(
存作品。开头 16 字节最后才写，所以存到一半断电，也不会留下坏的半个作品。
> bool clear(
删除：擦掉开头和名字，这个位置就空了。
> int next(
找下一个有作品的位置，转一圈；别处都空着就返回自己。
> static uint32_t at(
算出第几个位置从哪里开始。

## faces.h | 表情 | 5 种风格、每种 6 个表情，全是当场画的，没有用图片。
> /*
u 是屏幕高的十六分之一。所有大小都用 u 来算，所以换成大屏，脸会自动变大。
> static const int LOOKS
一共 5 种风格。
> /** 彩屏上每种风格
每种风格两种颜色。0.96 寸屏只有一种颜色，用不到它。
> template <class S> class Face {
准备一支“画笔”：记住屏幕中心 cx、cy，单位 u，线条粗细 t。
> void draw(
看是哪种风格，就交给哪一段去画。
> /** 圆角方块 */
基本功：圆角方块，是两个方块加四个圆拼成的。
> /** 弧线
画弧线，嘴巴和笑眼都靠它；再下面是画直线。
> /** 三角形
画三角形，猫耳朵、鼻子、尖牙都是它。
> /** 眼皮
用黑色从上面盖住一部分眼睛，斜着盖就像生气或难过；再下面是画眼泪。
> // ---------- 0 圆眼睛
最早的那张脸。
> for (int k = -1; k <= 1; k += 2) {
左右各画一只眼睛：闭着就是横线，睁着就是圆，再挖一个小高光；生气加眉毛。
> int my = cy + u * 3;
嘴巴：惊讶是小圆圈，其他是弧线，难过和生气时倒过来。
> // ---------- 1 机器人
两块圆角方块。没有嘴，全靠眼睛的形状表达。
> if (id == 0) s.disc(
开心时从下面挖掉一个圆，就成了笑眼；难过盖住外侧，生气盖住内侧。
> // ---------- 2 小猫
先画耳朵和胡子。
> x = cx + k * (u * 7 / 2);
再画眼睛：开心是弯弯的，睁开时中间有一条竖的瞳孔。
> tri(cx, cy + u * 2, u, u, true, true);
鼻子是倒过来的小三角；嘴巴平时是“w”形，难过有眼泪，生气露尖牙，睡觉头上有个“Z”。
> // ---------- 3 像素
把 6 个表情画在 16×8 的格子纸上，每一行变成一个数。想改像素脸，改这些数就行。
> const int k = s.w / 16
一格一格地填，每格之间留一条细缝。大屏上把眼睛和嘴巴拉开一点。
> // ---------- 4 独眼怪
先画一对角。闭眼是弧线加睫毛。
> int iy = id == 1
睁眼：一个大白圆，挖出黑色眼珠，再点一个高光。难过时眼皮垂下来，生气时眼皮往中间压。
> int my = cy + u * 5;
嘴巴：开心时露出两颗小牙，生气时是一排锯齿。

## motion.h | 舵机动作 | 把“走几步”“坐下”变成每一刻的舵机角度。
> /*
约定：90 度是中间。右边两条腿的舵机装反了，由这里换算，积木里就不用操心。
> class Motion {
最多管 16 个舵机。步子大小、快慢、左右偏差、柔和、中位修正都记在这里。
> void move(
让一个舵机在规定时间里转过去；或者四条腿一起转。
> /** 0 站
六个现成的姿势，每个姿势就是四条腿的角度。
> /** 0 前进
走路：每一步分成 8 小拍。
> void stop()
停在现在的位置。
> void tick(
每 20 毫秒算一次。
> while (left > 0
该走下一小拍了：对角的两条腿一组，轮流摆动，像小狗走路。后退和转弯只是把某些腿的方向反过来。
> for (int i = 0; i < N; i++) { if (!dur[i])
算每个舵机现在该在几度。开头和结尾慢、中间快，看起来就柔和。
> int angle(
报告角度，以及真正发给舵机的值。
> int32_t from[N]
内部的记录：从哪里、到哪里、现在在哪里、用多长时间。

## learn.h | 学习 | 四种简单的“人工智能”，全在板子上完成，不用联网。
> /*
看例子学、试错学、记习惯、微调步子。网页模拟用的也是这份代码。
> class Gesture {
认手势的第一步：记住最近 1 秒的晃动，共 50 次。
> /** 返回动静大小
把 50 次晃动总结成 8 个数：三个方向各晃多少、最猛一下、来回几次、忙不忙、大动作几次、朝上还是朝下。
> /** 返回 1 起的类别
第二步：拿这 8 个数和教过的例子比，找最像的三个，少数服从多数。都不像就说“不认识”。
> class Rl {
试错学习：手臂和手各有 5 个位置，一共 25 种姿势、4 种动作，列成一张打分表。
> bool can(
到头了就不能再往那边动；在能做的动作里找分数最高的。
> /** 选一个动作
大多数时候选最高分的，偶尔因为好奇乱试一个。不乱试，就发现不了更好的走法。
> /** mm：
前进了就加分，没动或后退就扣分，还会想一想“下一步大概能得几分”。试得越多，表就越准。
> class Habit {
记习惯：哪种反应常被夸，以后就多选它。
> class Tune {
微调步子：在最好的走法附近小小地改一下，走得更好就换掉。

## net.h | 联网 | 连 WiFi、对时间、查天气、和小智通话。
> /*
WiFi 密码只存在这块板子里，不进作品，也不会显示出来。
> #include <HTTPClient.h>
借来联网用的工具。caBundle 是一份证书名单，用来确认对方网站是真的。
> class Net {
给外面看的结果：忙不忙、小智接上没有、温度、湿度、下不下雨。
> bool saved()
存过密码没有、连上没有、时间对上没有。
> void saveWifi(
存密码、存小智接入点、全部忘掉。
> /** 开始连接
没存过密码就不打开无线，省电。连上后向国内的时间服务器对时，用北京时间。
> void connect()
另开一个小任务去连网，画面和按键不用停下来等。查天气也一样。
> void stopMcp()
结束或开始和小智通话。
> /** 取出小智
小智的口令排成一队，一次取一个。
> String ssid
存在内存里的名字、密码、接入点，以及口令队伍。
> void fetch() {
查天气：先问国际的 Open-Meteo，不通再问国内的备用线路。都只发城市位置，不发任何个人信息。
> static bool all(
收满指定长度的数据；按 WebSocket 的规矩打包发送。
> void serve() {
一直保持和小智的连接，断了就等一会儿再连，越等越久，最多等 60 秒。
> bool talk(
先打招呼换成 WebSocket 通话，然后收一句、答一句，每 25 秒说一声“我还在”。

## mcp.h | 听小智的话 | 把孩子起的口令登记给小智，小智就能指挥板子。
> /*
MCP 是一种约定：板子告诉小智“我会这些动作”，小智听懂你说的话以后，就来叫板子做。
> inline std::string mcpReply(
收到一句话，想好怎么回答。看不懂的不理。
> if (me == "initialize")
第一次见面：说明自己是谁、会用工具。
> else if (me == "tools/list")
小智问“你会什么”：把每句口令列成一个工具。
> } else if (me == "tools/call")
小智说“做这个”：启动对应的积木，并回答“已经开始做”。
> } else fail(
没有这个本领，就老实说没有。

## base.h | 小工具 | 随机数、正弦、开平方、限制范围，别的文件都要用。
> /*
自己写这几样，是为了板子和网页算出来完全一样。
> struct Rng
随机数：把一个数反复搅乱，看起来就没有规律。
> inline int isin(
正弦、开平方、把数限制在最小和最大之间。

## tank.h | 赛博鱼缸 | 鱼、水草、气泡、水面都是算出来的，没有用一张图片。
> /*
一整张彩色画面要 115KB，C3 放不下。所以先列一张“要画什么”的清单，再一条一条地上色。
> static const float PI2
自己写的快速正弦、余弦、平方根。不是特别准，但快，画面看不出差别。
> /** 颜色混合
让两种颜色混在一起，做出半透明；再把 24 位颜色变成屏幕用的 16 位，加一点小抖动，暗处就不会一块一块的。
> struct Species
一种鱼的长相：身体多高、尾巴多长、游得多快、什么颜色。
> template <int W
鱼缸的大小可以变：板子用 240，网页用 480，是同一份代码。
> void reset(
布置新鱼缸：种 14 棵水草，撒石头和沙粒，放气泡和浮尘，水面放平。
> /** 0~3 指定品种
加鱼、倾斜、加水、问水位、问剩多少鱼食、喂食。积木里的鱼缸动作就是调用这些。
> /** 光点召唤
放一个光点，鱼围过来；或者“砰”的一下，鱼四散逃开。
> /** 前进 ms 毫秒 */
时间往前走一点点，所有东西都动一下。
> float dt = clf(
先算水：倾斜时水面慢慢晃过去，太斜就流出来，加水时水位上升。
> if (lureOn)
光点、浮尘、气泡、水波、鱼食各动一步。
> for (int i = 0; i < nf; i++) swim(i, s);
每条鱼游一步，然后列出这一帧“要画什么”的清单。
> /** 画第 y0 行
给外面用的入口：算出第几行到第几行的颜色。
> static constexpr float FULL
水满的高度、最低水位、各种上限。
> static const Species& SP(
四种鱼的具体长相。改这里的数字，鱼就会变样。
> struct Fish {
每条鱼、每棵水草、每个气泡、每滴水各自的记录。
> float R(
一个范围内的随机小数；沙子表面的高低。
> /** 水面先按
算水面的形状：倾斜加上小波浪。
> void inject(
搅动水面、产生一圈水波、放一个新气泡。
> void spawn(
让一条鱼出场：大小、远近、从哪边游进来，都带一点随机，所以每条鱼都不一样。
> void swim(
一条鱼怎样决定往哪游。
> int bite = -1;
先看有没有鱼食，有就游过去吃。
> } else if (f.mode == GATHER)
被召唤就绕着光点转；被吓到就快逃；平时慢慢巡游，每隔几秒换个高度。
> for (int j = 0; j < nf; j++)
和旁边的鱼保持距离，到边上就掉头，不游出水面，也不钻进沙子。
> // ---------- 生成图形表
开始列清单。先准备画曲线、填色、渐变、椭圆的工具。
> void build() {
按从后到前的顺序列：后排水草、水、浮尘、鱼、鱼食、前排水草、气泡、水波、水滴、沙子和石头。
> void weed(
一棵水草：几片叶子，越往上越细，随着水流摆。
> void draw(
一条鱼：尾巴、背鳍、身体、花纹、胸鳍、眼睛，一层一层叠上去。
> // ---------- 上色
按清单把一行的每个点算出颜色。
> void path(
填一个形状：只涂在里面，边缘用半透明，看起来就没有锯齿。
> void glow(
发光的圆和空心的圆环。
> uint32_t tint(
换主题时整体改色调；画缸后的夜空和网格。
> void waterRow(
水的颜色，越深越暗，还有几道光柱。
> void topRow(
水面的亮边、沙子、玻璃反光。
> void hudRow(
左上角的爱心和右上角的数字。
`;function Z(b,p){const l=[];let a,d="",r;for(const u of b.split(`
`)){const t=u.trimEnd();if(t)if(t.startsWith("## ")){const[x,f,y]=t.slice(3).split(" | ");if(!p[x])throw new Error("没有源码 "+x);a={name:x,title:f,about:y,lines:p[x].replace(/\r/g,"").trimEnd().split(`
`),parts:[],at:0},l.push(a),d="",r=null}else if(t.startsWith("@@ "))d=t.slice(3);else if(t.startsWith("> ")){const x=t.slice(2).trim();let f=a.at;for(;f<a.lines.length&&!(a.lines[f].trim().startsWith(x)||a.lines[f].includes(x)&&a.lines[f].trim().length>60);)f++;if(f>=a.lines.length)throw new Error(a.name+" 里找不到："+x);r&&(r.to=f),r={from:f,to:a.lines.length,sec:d,text:""},d="",a.parts.push(r),a.at=f+1}else{if(!r)throw new Error("解释前面没有源码行："+t);r.text+=(r.text?`
`:"")+t}}for(const u of l){u.parts[0].from&&(u.parts[0].from=0);for(const t of u.parts)t.code=u.lines.slice(t.from,t.to).join(`
`).replace(/^\n+|\s+$/g,""),t.no=t.from+1}return l}const $=/^(?:static|const|void|int|bool|float|char|return|if|else|for|while|switch|case|default|break|continue|struct|class|enum|public|private|inline|virtual|override|new|delete|true|false|nullptr|auto|unsigned|template|typedef|namespace|uint8_t|uint16_t|uint32_t|int8_t|int16_t|int32_t|size_t)$/,T=b=>b.replace(/[&<>]/g,p=>({"&":"&amp;","<":"&lt;",">":"&gt;"})[p]);function Q(b){return b.replace(/(\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(^[ \t]*#\w+)|([A-Za-z_]\w*)|(\b\d[\w.]*)|([\s\S])/gm,(p,l,a,d,r,u)=>l?'<i class="c">'+T(l)+"</i>":a?'<i class="s">'+T(a)+"</i>":d?'<i class="k">'+T(d)+"</i>":r?$.test(r)?'<i class="k">'+r+"</i>":r:u?'<i class="n">'+u+"</i>":T(p))}const v=Z(K+`
`+Y,{"main.cpp":W,"vm.h":q,"slots.h":j,"faces.h":z,"motion.h":G,"learn.h":H,"net.h":U,"mcp.h":V,"base.h":J,"tank.h":X}),nn={class:"sys"},tn={class:"top"},en={key:0,class:"btn ghost small",href:"../#/pages/home/index"},sn={class:"btn ghost small",href:"index.html?from=maker"},an={class:"card",open:""},rn={class:"seek"},fn={class:"tabs","aria-label":"源码文件"},on=["onClick"],cn={key:0,role:"status"},ln={class:"about"},dn={key:0,class:"secs","aria-label":"本文件小节"},un=["onClick"],mn={class:"pairs"},pn={key:0},xn=["id"],_n={tabindex:"0"},bn=["innerHTML"],yn=["onClick"],vn={__name:"System",setup(b){const p=new URLSearchParams(location.hash.slice(1)),l=I(Math.max(0,v.findIndex(e=>e.name===p.get("f")))),a=I(""),d=O(()=>v[l.value]),r=new Map,u=e=>(r.has(e)||r.set(e,Q(e.code)),r.get(e)),t=O(()=>{const e=a.value.trim().toLowerCase();return e.length<1?null:v.flatMap((i,n)=>i.parts.filter(_=>_.text.toLowerCase().includes(e)||_.code.toLowerCase().includes(e)).map(_=>({..._,src:_,f:i.name,i:n}))).slice(0,60)}),x=O(()=>t.value||d.value.parts.map(e=>({...e,src:e}))),f=O(()=>d.value.parts.filter(e=>e.sec));function y(e,i){l.value=e,a.value="",history.replaceState(null,"","#f="+v[e].name),N(()=>{const n=i&&document.getElementById("L"+i);n?n.scrollIntoView({block:"center"}):scrollTo(0,0)})}const A=v.reduce((e,i)=>e+i.lines.length,0);return p.get("l")&&N(()=>y(l.value,p.get("l"))),(e,i)=>(o(),c("main",nn,[s("header",tn,[w(R)?(o(),c("a",en,[S(F,{n:"home",s:16}),i[1]||(i[1]=k("主页",-1))])):g("",!0),s("a",sn,[S(F,{n:"back",s:16}),i[2]||(i[2]=k("学员工坊",-1))]),i[3]||(i[3]=s("h1",null,"工坊系统里面写了什么",-1))]),s("details",an,[i[6]||(i[6]=s("summary",null,[s("b",null,"先看懂它是什么")],-1)),s("p",null,[i[4]||(i[4]=k("装进板子的是一个 ",-1)),i[5]||(i[5]=s("b",null,".bin",-1)),k(" 文件，约 1.2MB，里面是芯片才懂的机器码。人写的是下面这些源码，共 "+m(w(A))+" 行，电脑把它们“编译”成那个文件。",1)]),i[7]||(i[7]=B('<ol class="flow"><li><b>源码</b>人写的，看得懂</li><li><b>编译</b>电脑翻译成机器码</li><li><b>安装工坊系统</b>写进板子，只做一次</li><li><b>传作品</b>你的积木变成一小段数据，几秒送到</li><li><b>虚拟机</b>照着数据指挥屏幕和马达</li></ol><p class="soft">.bin 里除了这些源码，还有芯片厂家的启动程序、WiFi 等公用程序，以及激光测距模块的开源驱动（VL53L0X，来自 Pololu，这里不逐句讲）。</p>',2))]),s("label",rn,[S(F,{n:"eye",s:18}),L(s("input",{"onUpdate:modelValue":i[0]||(i[0]=n=>a.value=n),type:"search",placeholder:"找一找，例如：表情、BOOT、震动","aria-label":"在源码和解释里查找"},null,512),[[P,a.value]])]),s("nav",fn,[(o(!0),c(h,null,E(w(v),(n,_)=>(o(),c("button",{key:n.name,class:C({on:!t.value&&_===l.value}),onClick:hn=>y(_)},[s("b",null,m(n.title),1),s("small",null,m(n.name),1)],10,on))),128))]),t.value?(o(),c("p",cn,m(t.value.length?`找到 ${t.value.length}${t.value.length===60?" 多":""} 处`:"没有找到，换个词试试"),1)):(o(),c(h,{key:1},[s("p",ln,m(d.value.about),1),f.value.length?(o(),c("nav",dn,[(o(!0),c(h,null,E(f.value,n=>(o(),c("button",{key:n.no,onClick:_=>y(l.value,n.no)},m(n.sec),9,un))),128))])):g("",!0)],64)),s("section",mn,[(o(!0),c(h,null,E(x.value,n=>(o(),c(h,{key:(n.f||d.value.name)+n.no},[n.sec&&!t.value?(o(),c("h2",pn,m(n.sec),1)):g("",!0),s("article",{id:t.value?void 0:"L"+n.no},[s("pre",_n,[s("em",null,m(n.no),1),s("code",{innerHTML:u(n.src)},null,8,bn)]),s("div",null,[s("p",null,m(n.text),1),t.value?(o(),c("button",{key:0,class:"btn ghost small",onClick:_=>y(n.i,n.no)},m(n.f)+" 第 "+m(n.no)+" 行",9,yn)):g("",!0)])],8,xn)],64))),128))])]))}};D("system","kids").then(b=>b&&M(vn).mount("#app"));
