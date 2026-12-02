// Copy to config.h (git-ignored) and fill in.
#pragma once

#define WIFI_SSID      "your-wifi"
#define WIFI_PASSWORD  "your-wifi-password"

// IP of the PC running `docker compose up` (broker port 1883), or your cloud broker
#define MQTT_HOST      "192.168.1.50"
#define MQTT_PORT      1883
#define MQTT_USER      "campus"           // MQTT_USERNAME from .env
#define MQTT_PASSWORD  "change-me-mqtt"   // MQTT_PASSWORD from .env

// Must match an asset in config/campus.json
#define ASSET_ID       "C101"
#define BUILDING_ID    "A"
