"""Shared local SparkSession factory configured for Delta Lake on Windows/macOS/Linux."""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
LOCAL_DIR = REPO_ROOT / ".local"
LAKEHOUSE_DIR = LOCAL_DIR / "lakehouse"


def _configure_java() -> str | None:
    """Ensure JAVA_HOME points to a usable JDK 17+ before PySpark boots the JVM."""
    java_exe = "java.exe" if os.name == "nt" else "java"

    current_java_home = os.environ.get("JAVA_HOME", "").strip()
    if current_java_home and (Path(current_java_home) / "bin" / java_exe).exists():
        return current_java_home

    system_java = shutil.which("java")
    if system_java:
        return str(Path(system_java).resolve().parent.parent)

    portable_root = LOCAL_DIR / "jdk"
    if portable_root.exists():
        candidates = sorted(portable_root.rglob(java_exe))
        for candidate in candidates:
            if candidate.parent.name == "bin":
                jdk_home = candidate.parent.parent
                os.environ["JAVA_HOME"] = str(jdk_home)
                os.environ["PATH"] = f"{candidate.parent}{os.pathsep}{os.environ.get('PATH', '')}"
                return str(jdk_home)

    raise RuntimeError(
        "Java 17+ (JDK) is required for PySpark 4.0 + Delta Lake 4.0. "
        "Install Temurin JDK 17+ and set JAVA_HOME, or place a portable JDK under .local/jdk/."
    )


def _configure_windows_hadoop() -> str | None:
    """Ensure HADOOP_HOME has winutils.exe on Windows to prevent NativeIO errors."""
    if os.name != "nt":
        return None

    env_hadoop = os.environ.get("HADOOP_HOME", "").strip()
    if env_hadoop and (Path(env_hadoop) / "bin" / "winutils.exe").exists():
        hadoop_home = Path(env_hadoop)
    else:
        local_hadoop = LOCAL_DIR / "hadoop"
        if (local_hadoop / "bin" / "winutils.exe").exists():
            hadoop_home = local_hadoop
        else:
            return None

    hadoop_bin = hadoop_home / "bin"
    os.environ["HADOOP_HOME"] = str(hadoop_home)
    os.environ["hadoop.home.dir"] = str(hadoop_home)
    if str(hadoop_bin) not in os.environ.get("PATH", ""):
        os.environ["PATH"] = f"{hadoop_bin}{os.pathsep}{os.environ.get('PATH', '')}"
    return str(hadoop_bin)


def create_spark_session(
    app_name: str = "beer-game-lakehouse",
    master: str = "local[*]",
):
    """Build and return a local SparkSession with Delta Lake extensions enabled."""
    _configure_java()
    hadoop_bin = _configure_windows_hadoop()

    os.environ["PYSPARK_PYTHON"] = sys.executable
    os.environ["PYSPARK_DRIVER_PYTHON"] = sys.executable

    spark_tmp_dir = LAKEHOUSE_DIR / "spark-tmp"
    ivy_cache_dir = LAKEHOUSE_DIR / "ivy-cache"
    spark_tmp_dir.mkdir(parents=True, exist_ok=True)
    ivy_cache_dir.mkdir(parents=True, exist_ok=True)

    # Import PySpark/Delta only after JAVA_HOME & HADOOP_HOME are set.
    from delta import configure_spark_with_delta_pip
    from pyspark.sql import SparkSession

    builder = (
        SparkSession.builder
        .appName(app_name)
        .master(master)
        .config("spark.sql.extensions", "io.delta.sql.DeltaSparkSessionExtension")
        .config(
            "spark.sql.catalog.spark_catalog",
            "org.apache.spark.sql.delta.catalog.DeltaCatalog",
        )
        .config("spark.local.dir", str(spark_tmp_dir))
        .config("spark.jars.ivy", str(ivy_cache_dir))
        .config("spark.sql.shuffle.partitions", "2")
        .config("spark.ui.enabled", "false")
    )

    if hadoop_bin:
        # Use forward slashes so Spark's Java option parser does not strip backslashes.
        hadoop_bin_posix = hadoop_bin.replace("\\", "/")
        builder = builder.config(
            "spark.driver.extraJavaOptions",
            f"-Djava.library.path={hadoop_bin_posix}",
        )

    spark = configure_spark_with_delta_pip(builder).getOrCreate()

    if hadoop_bin:
        hadoop_dll = Path(hadoop_bin) / "hadoop.dll"
        if hadoop_dll.exists():
            # Explicitly load hadoop.dll for Spark 4.0 on Windows when running in local mode.
            spark._jvm.System.load(str(hadoop_dll))

    spark.sparkContext.setLogLevel("WARN")
    return spark
