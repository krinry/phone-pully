#!/usr/bin/env bash
set -e

echo "==================================================="
echo "  Phone Pully MDM - Device Owner Provisioning Tool"
echo "==================================================="
echo ""
echo "Checking ADB connection..."
adb devices
echo ""
echo "Setting Device Owner to com.krinry.phonepully..."
adb shell dpm set-device-owner com.krinry.phonepully/.receivers.AdminReceiver

echo ""
echo "[SUCCESS] Phone Pully is now registered as Device Owner!"
echo "Baseline restrictions (uninstall block, factory reset block) are now active."
