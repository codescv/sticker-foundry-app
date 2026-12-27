package dev.stickerfoundry.app;

import androidx.annotation.Nullable;

/**
 * Pure-Java (Android-free, unit-testable) state machine for the in-app Android APK update
 * "download -> verify -> install directly" flow.
 */
final class DirectInstallCoordinator {

    enum Action {
        NONE,
        LAUNCH_INSTALLER,
        REQUEST_PERMISSION
    }

    interface PathPredicate {
        boolean test(String apkPath);
    }

    @Nullable private volatile String pendingApkPath;

    @Nullable
    String getPendingApkPath() {
        return pendingApkPath;
    }

    boolean hasPending() {
        return pendingApkPath != null;
    }

    synchronized Action onApkReady(@Nullable String apkPath, boolean canRequestPackageInstalls) {
        if (apkPath == null || apkPath.trim().isEmpty()) {
            return Action.NONE;
        }
        if (canRequestPackageInstalls) {
            pendingApkPath = null;
            return Action.LAUNCH_INSTALLER;
        }
        pendingApkPath = apkPath;
        return Action.REQUEST_PERMISSION;
    }

    synchronized void queuePending(@Nullable String apkPath) {
        if (apkPath == null || apkPath.trim().isEmpty()) {
            return;
        }
        pendingApkPath = apkPath;
    }

    synchronized void restorePendingIfEmpty(@Nullable String apkPath) {
        if (pendingApkPath == null && apkPath != null && !apkPath.trim().isEmpty()) {
            pendingApkPath = apkPath;
        }
    }

    @Nullable
    synchronized String consumePendingIfReady(
        boolean canRequestPackageInstalls,
        PathPredicate fileExists
    ) {
        String current = pendingApkPath;
        if (current == null || !canRequestPackageInstalls) {
            return null;
        }
        pendingApkPath = null;
        return fileExists.test(current) ? current : null;
    }

    synchronized Action onAppForegrounded(boolean canRequestPackageInstalls, boolean pendingFileExists) {
        String consumed = consumePendingIfReady(canRequestPackageInstalls, path -> pendingFileExists);
        return consumed != null ? Action.LAUNCH_INSTALLER : Action.NONE;
    }

    synchronized void clearPending() {
        pendingApkPath = null;
    }
}
