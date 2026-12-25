import AsyncStorage from "@react-native-async-storage/async-storage";
import { Stack } from "expo-router";
import { useEffect } from "react";
import { PermissionsAndroid, Platform } from "react-native";

const firstRunPermissionKey = "naber_android_media_permissions_requested";
let firstRunPermissionRequest: Promise<void> | undefined;

async function requestFirstRunPermissions() {
  if (await AsyncStorage.getItem(firstRunPermissionKey)) return;

  await PermissionsAndroid.requestMultiple([
    PermissionsAndroid.PERMISSIONS.CAMERA,
    PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
  ]);
  await AsyncStorage.setItem(firstRunPermissionKey, "1");
}

export default function RootLayout() {
  useEffect(() => {
    if (Platform.OS !== "android" || firstRunPermissionRequest) return;
    firstRunPermissionRequest = requestFirstRunPermissions().catch((error) => {
      firstRunPermissionRequest = undefined;
      console.warn("Android media permission request failed", error);
    });
  }, []);

  return <Stack screenOptions={{ headerShown: false }} />;
}
