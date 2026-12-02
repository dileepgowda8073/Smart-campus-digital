/*
 * Smart Campus Digital Twin - ESP32 classroom sensor node
 *
 * Sensors
 *   PIR (HC-SR501)      -> GPIO 27   motion / occupancy
 *   DHT22               -> GPIO 4    temperature + humidity
 *   ACS712-20A (analog) -> GPIO 34   room circuit current (via voltage divider to 3.3 V!)
 *   Relay (lights)      -> GPIO 26   remote "lights_off" from the twin
 *   Relay (AC)          -> GPIO 25   remote "hvac_off" from the twin
 *
 * Publishes the same JSON the simulator sends, so the cloud backend treats a real
 * room exactly like a virtual one:
 *   campus/telemetry/<BUILDING>/<ASSET_ID>
 * Listens for commands on
 *   campus/cmd/<ASSET_ID>
 *
 * Libraries (Arduino Library Manager): PubSubClient (Nick O'Leary), ArduinoJson 7,
 * DHT sensor library (Adafruit) + Adafruit Unified Sensor.
 */
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <time.h>
#include "config.h"   // copy config.example.h -> config.h and fill in

#define PIN_PIR 27
#define PIN_DHT 4
#define PIN_CURRENT 34
#define PIN_RELAY_LIGHTS 26
#define PIN_RELAY_HVAC 25

const unsigned long PUBLISH_MS = 2000;
const unsigned long VACANT_AFTER_MS = 5UL * 60UL * 1000UL;  // no motion for 5 min -> room is free
const float MAINS_V = 230.0;

DHT dht(PIN_DHT, DHT22);
WiFiClient net;
PubSubClient mqtt(net);

String telemetryTopic = String("campus/telemetry/") + BUILDING_ID + "/" + ASSET_ID;
String commandTopic = String("campus/cmd/") + ASSET_ID;

unsigned long lastMotion = 0, lastPublish = 0;
bool lightsOn = true, hvacOn = true;
float currentOffsetV = 1.65;  // ACS712 zero-current output after divider; calibrated at boot

void setRelays() {
  digitalWrite(PIN_RELAY_LIGHTS, lightsOn ? HIGH : LOW);
  digitalWrite(PIN_RELAY_HVAC, hvacOn ? HIGH : LOW);
}

// RMS current over ~4 mains cycles
float readCurrentA() {
  const int N = 400;
  double sumSq = 0;
  for (int i = 0; i < N; i++) {
    float v = analogReadMilliVolts(PIN_CURRENT) / 1000.0 - currentOffsetV;
    sumSq += v * v;
    delayMicroseconds(200);
  }
  float vrms = sqrt(sumSq / N);
  return vrms / (0.100 * 0.66);  // 100 mV/A sensor, 0.66 divider (5 V -> 3.3 V)
}

void onCommand(char* topic, byte* payload, unsigned int len) {
  JsonDocument doc;
  if (deserializeJson(doc, payload, len)) return;
  String action = doc["action"] | "";
  if (action == "lights_off" || action == "all_off") lightsOn = false;
  if (action == "hvac_off" || action == "all_off") hvacOn = false;
  setRelays();
  Serial.printf("command: %s\n", action.c_str());
}

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.printf("\nWiFi OK, IP %s\n", WiFi.localIP().toString().c_str());
  configTime(0, 0, "pool.ntp.org");  // UTC timestamps for the cloud
}

void connectMqtt() {
  while (!mqtt.connected()) {
    String id = String("esp32-") + ASSET_ID;
    String willTopic = String("campus/status/") + ASSET_ID;
    if (mqtt.connect(id.c_str(), MQTT_USER, MQTT_PASSWORD, willTopic.c_str(), 1, true, "offline")) {
      mqtt.publish(willTopic.c_str(), "online", true);
      mqtt.subscribe(commandTopic.c_str(), 1);
      Serial.println("MQTT connected");
    } else {
      Serial.printf("MQTT failed rc=%d, retrying\n", mqtt.state());
      delay(2000);
    }
  }
}

String isoNow() {
  time_t now = time(nullptr);
  struct tm t;
  gmtime_r(&now, &t);
  char buf[32];
  strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", &t);
  return String(buf);
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_PIR, INPUT);
  pinMode(PIN_RELAY_LIGHTS, OUTPUT);
  pinMode(PIN_RELAY_HVAC, OUTPUT);
  setRelays();
  dht.begin();
  analogSetPinAttenuation(PIN_CURRENT, ADC_11db);
  // calibrate zero-current offset (make sure the room circuit is idle at boot)
  double acc = 0;
  for (int i = 0; i < 200; i++) { acc += analogReadMilliVolts(PIN_CURRENT) / 1000.0; delay(2); }
  currentOffsetV = acc / 200;
  connectWiFi();
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onCommand);
  mqtt.setBufferSize(512);
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) connectWiFi();
  if (!mqtt.connected()) connectMqtt();
  mqtt.loop();

  if (digitalRead(PIN_PIR) == HIGH) lastMotion = millis();
  bool occupied = lastMotion != 0 && millis() - lastMotion < VACANT_AFTER_MS;
  static bool wasOccupied = false;
  if (occupied && !wasOccupied) { lightsOn = hvacOn = true; setRelays(); }  // people came back: restore
  wasOccupied = occupied;

  if (millis() - lastPublish < PUBLISH_MS) return;
  lastPublish = millis();

  float temp = dht.readTemperature();
  float hum = dht.readHumidity();
  float amps = readCurrentA();

  JsonDocument doc;
  doc["asset_id"] = ASSET_ID;
  doc["type"] = "classroom";
  doc["building"] = BUILDING_ID;
  doc["device_id"] = String("esp32-") + ASSET_ID;
  doc["ts"] = isoNow();
  JsonObject m = doc["metrics"].to<JsonObject>();
  m["occupied"] = occupied;
  m["people"] = occupied ? 1 : 0;  // PIR detects presence, not head count; add a door counter for counts
  if (!isnan(temp)) m["temperature"] = round(temp * 10) / 10.0;
  if (!isnan(hum)) m["humidity"] = round(hum * 10) / 10.0;
  m["power_kw"] = round(amps * MAINS_V / 10.0) / 100.0;
  m["lights_on"] = lightsOn;
  m["hvac_on"] = hvacOn;

  char buf[512];
  size_t n = serializeJson(doc, buf);
  mqtt.publish(telemetryTopic.c_str(), buf, n);
}
