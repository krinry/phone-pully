@echo off
echo ===================================================
echo   Phone Pully MDM - Device Owner Provisioning Tool
echo ===================================================
echo.
echo Checking ADB connection...
adb devices
echo.
echo Please ensure your child phone has USB Debugging enabled and no existing accounts (Google/WhatsApp) are logged in yet (or device is freshly reset).
echo.
pause
echo.
echo Setting Device Owner to com.krinry.phonepully...
adb shell dpm set-device-owner com.krinry.phonepully/.receivers.AdminReceiver
echo.
if %ERRORLEVEL% EQU 0 (
    echo [SUCCESS] Phone Pully is now registered as Device Owner!
    echo Baseline restrictions (uninstall block, factory reset block) are now active.
) else (
    echo [ERROR] Failed to set Device Owner. 
    echo If an account already exists, remove it under Settings -> Accounts or run on a factory-fresh device.
)
echo.
pause
