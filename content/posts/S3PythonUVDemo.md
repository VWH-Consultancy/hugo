---
title: "S3 CRUD in Python with uv and boto3"
date: 2026-11-14
draft: false
tags: ["python", "s3", "uv", "boto3", "docker"]
summary: "Create, read, list, update and delete files in S3-compatible storage with Python and boto3, using uv to manage Python and the packages, and Docker for local storage."
---

Every business that moves data around eventually needs somewhere to put it, and ETL almost always lands in the same place: object storage, because the S3 API won. This post builds a small Python app that creates, reads, lists, updates and deletes files in S3-compatible storage.

It uses [boto3](https://docs.aws.amazon.com/boto3/latest/), the AWS library for Python, and [uv](https://docs.astral.sh/uv/), which installs Python and manages the packages. The storage runs in Docker, so you don't need an AWS account.

**Example Project:** https://github.com/VWH-Consultancy/S3PythonUVDemo

---

# Prerequisites

- [uv](https://docs.astral.sh/uv/getting-started/installation/)
- Docker

You don't need to install Python yourself. uv downloads a suitable version if you don't have one.

---

# Step 1 - Create the project

```bash
mkdir s3-python-uv && cd s3-python-uv
uv init --bare --no-package --python 3.13
uv add boto3
```

`uv add` writes two files. `pyproject.toml` lists what the app needs, and `uv.lock` records the exact version of every package, so another computer gets the same ones. Commit both. They replace `requirements.txt`.

---

# Step 2 - Run the storage

[RustFS](https://rustfs.com) is an open source object store that speaks the S3 API. Save this as `compose.yaml`:

```yaml
services:
  s3:
    image: rustfs/rustfs:latest
    ports: ["127.0.0.1:9000:9000"]
    # Local demo values, the same as the defaults in app.py
    environment:
      RUSTFS_ACCESS_KEY: minioadmin
      RUSTFS_SECRET_KEY: minioadmin

  # Only starts when asked: docker compose run --build --rm app
  app:
    build: .
    profiles: [app]
    depends_on: [s3]
    environment:
      S3_ENDPOINT_URL: http://s3:9000
```

Then start it:

```bash
docker compose up -d --wait
```

The passwords are for local use only, and `127.0.0.1` keeps the storage off your network. If port 9000 is already taken, change the first number and set `S3_ENDPOINT_URL` to match.

---

# Step 3 - The app

Save this as `app.py`:

```python
import os

import boto3

BUCKET = "test-bucket"

# The defaults match the local storage in compose.yaml.
s3 = boto3.client(
    "s3",
    endpoint_url=os.getenv("S3_ENDPOINT_URL", "http://localhost:9000"),
    aws_access_key_id=os.getenv("AWS_ACCESS_KEY_ID", "minioadmin"),
    aws_secret_access_key=os.getenv("AWS_SECRET_ACCESS_KEY", "minioadmin"),
    region_name="us-east-1",
)


def save(key: str, text: str) -> None:
    """Creates the object, or replaces it if the key already exists."""
    s3.put_object(Bucket=BUCKET, Key=key, Body=text.encode(), ContentType="text/plain; charset=utf-8")


def read(key: str) -> str:
    return s3.get_object(Bucket=BUCKET, Key=key)["Body"].read().decode()


def keys() -> list[str]:
    """Lists every key. S3 returns at most 1,000 at a time, so this asks for each page."""
    pages = s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET)
    return [item["Key"] for page in pages for item in page.get("Contents", [])]


def delete(key: str) -> None:
    s3.delete_object(Bucket=BUCKET, Key=key)


def main() -> None:
    s3.create_bucket(Bucket=BUCKET)

    save("hello.txt", "Hello from Python")
    save("notes.txt", "uv installed everything for this")
    print("Created:", keys())
    print("Read hello.txt:", read("hello.txt"))

    save("hello.txt", "Hello again from Python")
    print("Updated hello.txt:", read("hello.txt"))

    delete("hello.txt")
    print("Deleted hello.txt:", keys())

    delete("notes.txt")
    print("Deleted notes.txt:", keys())


if __name__ == "__main__":
    main()
```

A few things to know about S3:

- **There is no update.** Saving to a key that already exists replaces the whole object, so `save` covers both create and update.
- **Lists come in pages.** One request returns at most 1,000 keys. The paginator asks for the rest, so the app doesn't quietly miss files once a bucket grows.
- **Deleting something that isn't there is not an error.** S3 reports success either way.

The endpoint and credentials come from environment variables, so the same code can use another S3-compatible store. On Amazon S3 itself, also set your own region and pick a bucket name nobody else has used. Outside `us-east-1`, `create_bucket` needs the region in a `LocationConstraint` too.

---

# Step 4 - Run it

```bash
uv run app.py
```

`uv run` creates the virtual environment and installs the packages if it needs to, so there is nothing to activate:

```text
Created: ['hello.txt', 'notes.txt']
Read hello.txt: Hello from Python
Updated hello.txt: Hello again from Python
Deleted hello.txt: ['notes.txt']
Deleted notes.txt: []
```

---

# Step 5 - Run it in Docker

Save this as `Dockerfile`:

```dockerfile
FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --locked
COPY app.py .

CMD ["uv", "run", "--locked", "app.py"]
```

The packages are installed before `app.py` is copied in, so changing the code doesn't install them again. `--locked` stops the build if `uv.lock` is out of date.

```bash
docker compose run --build --rm app
```

Inside Docker the app reaches the storage at `http://s3:9000`, because `localhost` there means the app's own container.

To stop the storage and delete what's in it:

```bash
docker compose down -v
```

---

# Before you use this for real

- **Don't use the main account.** Give each app its own access key, limited to the buckets it needs.
- **Turn on versioning** if replacing or deleting a file by mistake would hurt.
- **Stream large files.** `read` and `save` hold the whole file in memory. boto3's `upload_file` and `download_file` work from disk and split large files into parts.
