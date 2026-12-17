package local.reader.app;

import android.content.Context;
import android.content.pm.ApplicationInfo;

/** Reads build facts from the package itself (no generated BuildConfig needed). */
final class BuildConfigFlags {
    private BuildConfigFlags() {}

    static boolean DEBUGGABLE(Context c) {
        return (c.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    static String versionName(Context c) {
        try {
            return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "unknown";
        }
    }
}
