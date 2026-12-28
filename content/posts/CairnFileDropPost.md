---
title: "A File Drop App on Cairn in .NET, TypeScript and Python"
date: 2026-12-26
draft: false
tags: ["cairn", "s3", "dotnet", "typescript", "python", "uv", "docker"]
summary: "Run Cairn, a self-hosted S3-compatible object store, in Docker and build the same small file drop command line app in .NET, TypeScript and Python."
---

[Cairn](https://github.com/Harsh-2002/Cairn) is a self-hosted object store written in Rust. It is one binary with a web console, and it speaks the S3 API. This post runs it in Docker and builds the same small app against it in three languages: a file drop that can store a file, list files, create a sharing link and remove a file.

Everything runs locally and does not require an AWS account.

**Example Project:** https://github.com/VWH-Consultancy/CairnFileDropDemo

---

# What Cairn is

It's easy to take Cairn for a database, but it is an object store. According to its [overview](https://github.com/Harsh-2002/Cairn/blob/main/docs/overview.md) and README:

- Each object is stored as durable files on the local filesystem.
- An embedded SQLite database holds the index, which can be rebuilt from those files.
- There is no separate database or storage service to run.
- It supports multipart uploads, versioning, presigned URLs, Object Lock and lifecycle rules.
- Copies on other machines come from asynchronous replication, so they can lag behind.

Because it speaks S3, there is no Cairn client library to learn. Each app below uses the standard AWS SDK for its language and points it at a different address.

---

# Prerequisites

- Docker. Cairn needs a Linux 5.6 or newer kernel, which Docker Desktop provides on a Mac.
- .NET 10 SDK
- Node.js 26
- [uv](https://docs.astral.sh/uv/) for Python

---

# Step 1 - Running Cairn

Create the credentials file **once** and keep it with the data. Losing the master key means losing access to anything encrypted with it.

```bash
(umask 077; set -C; cat > cairn.env <<EOF
CAIRN_MASTER_KEY=$(openssl rand -hex 32)
CAIRN_ROOT_ACCESS_KEY=cairn
CAIRN_ROOT_SECRET_KEY=$(openssl rand -hex 24)
CAIRN_API_PUBLIC_URL=http://localhost:7373
CAIRN_CONSOLE_PUBLIC_URL=http://localhost:7374
EOF
)

docker run -d --name cairn \
  -p 127.0.0.1:7373:7373 -p 127.0.0.1:7374:7374 \
  -v cairn-data:/data --env-file ./cairn.env \
  ghcr.io/harsh-2002/cairn:latest

curl http://localhost:7373/readyz
```

The project's README only sets the master key. When I tried that with release `v2026.11.16`, the container stopped with `refusing to serve on a non-loopback address with the default root secret`. Setting `CAIRN_ROOT_SECRET_KEY` as above fixes it, and it's a sensible thing for a server to refuse.

The two public URLs tell the console where to reach the API. Without them it asks for the API address before you can use uploads, previews or direct links.

The S3 API is on port 7373 and the web console is on port 7374. Sign in to the console with the root access key and secret from `cairn.env`:

![The Cairn console overview page, showing bucket, object and storage totals](../../images/cairn-overview.png)

Load the credentials into your shell for the apps:

```bash
set -a; . ./cairn.env; set +a
export CAIRN_ACCESS_KEY=$CAIRN_ROOT_ACCESS_KEY
export CAIRN_SECRET_KEY=$CAIRN_ROOT_SECRET_KEY
```

---

# Step 2 - The commands

All three apps behave the same way and share one bucket called `drop`:

```text
drop put <file>     store a file
drop ls             list files with their sizes
drop share <name>   print a link that works for one hour
drop rm <name>      remove a file
```

Two settings are needed in every language:

- **Path-style addressing.** The SDKs default to putting the bucket in the hostname, like `drop.localhost`. Path style uses `localhost:7373/drop` instead.
- **A region.** Cairn doesn't have regions, but S3 request signing includes one, so the SDKs need a value.

---

# Step 3 - .NET

```bash
dotnet new console -n CairnDrop -o dotnet
cd dotnet
dotnet add package AWSSDK.S3
```

Replace `Program.cs`:

```csharp
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;

const string Bucket = "drop";
string Env(string name, string fallback) => Environment.GetEnvironmentVariable(name) ?? fallback;

var endpoint = Env("CAIRN_URL", "http://localhost:7373");
using var s3 = new AmazonS3Client(
    new BasicAWSCredentials(Env("CAIRN_ACCESS_KEY", "cairn"), Env("CAIRN_SECRET_KEY", "cairnadmin")),
    new AmazonS3Config { ServiceURL = endpoint, AuthenticationRegion = "us-east-1", ForcePathStyle = true });

try
{
    await s3.HeadBucketAsync(new HeadBucketRequest { BucketName = Bucket });
}
catch (AmazonS3Exception err) when (err.StatusCode == System.Net.HttpStatusCode.NotFound)
{
    await s3.PutBucketAsync(Bucket);
}

switch (args)
{
    case ["put", var path]:
        var name = Path.GetFileName(path);
        await s3.PutObjectAsync(new PutObjectRequest { BucketName = Bucket, Key = name, FilePath = path });
        Console.WriteLine($"stored {name}");
        break;
    case ["ls"]:
        await foreach (var o in s3.Paginators.ListObjectsV2(new ListObjectsV2Request { BucketName = Bucket }).S3Objects)
            Console.WriteLine($"{o.Size}\t{o.Key}");
        break;
    case ["share", var key]:
        Console.WriteLine(s3.GetPreSignedURL(new GetPreSignedUrlRequest
        {
            BucketName = Bucket,
            Key = key,
            Expires = DateTime.UtcNow.AddHours(1),
            Protocol = endpoint.StartsWith("https") ? Protocol.HTTPS : Protocol.HTTP,
        }));
        break;
    case ["rm", var key]:
        await s3.DeleteObjectAsync(Bucket, key);
        Console.WriteLine($"removed {key}");
        break;
    default:
        Console.Error.WriteLine("usage: drop put <file> | ls | share <name> | rm <name>");
        return 1;
}
return 0;
```

The .NET SDK creates `https` links unless told otherwise, which is why `Protocol` is set from the endpoint.

```bash
echo "hello from dotnet" > net.txt
dotnet run -- put net.txt
```

---

# Step 4 - TypeScript

Node 26 runs TypeScript files directly, so there is no build step.

```bash
mkdir typescript && cd typescript
npm init -y
npm pkg set type=module
npm install @aws-sdk/client-s3 @aws-sdk/s3-request-presigner
```

Create `drop.ts`:

```typescript
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client, paginateListObjectsV2 } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

const Bucket = "drop";
const s3 = new S3Client({
  endpoint: process.env.CAIRN_URL ?? "http://localhost:7373",
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.CAIRN_ACCESS_KEY ?? "cairn",
    secretAccessKey: process.env.CAIRN_SECRET_KEY ?? "cairnadmin",
  },
});

const [command, arg] = process.argv.slice(2);

await s3.send(new HeadBucketCommand({ Bucket })).catch((err) => {
  if (err.$metadata?.httpStatusCode !== 404) throw err;
  return s3.send(new CreateBucketCommand({ Bucket }));
});

if (command === "put" && arg) {
  const { size } = await stat(arg);
  await s3.send(new PutObjectCommand({ Bucket, Key: basename(arg), Body: createReadStream(arg), ContentLength: size }));
  console.log(`stored ${basename(arg)}`);
} else if (command === "ls") {
  for await (const page of paginateListObjectsV2({ client: s3 }, { Bucket })) {
    for (const o of page.Contents ?? []) console.log(`${o.Size}\t${o.Key}`);
  }
} else if (command === "share" && arg) {
  console.log(await getSignedUrl(s3, new GetObjectCommand({ Bucket, Key: arg }), { expiresIn: 3600 }));
} else if (command === "rm" && arg) {
  await s3.send(new DeleteObjectCommand({ Bucket, Key: arg }));
  console.log(`removed ${arg}`);
} else {
  console.error("usage: drop put <file> | ls | share <name> | rm <name>");
  process.exitCode = 1;
}
```

```bash
echo "hello from ts" > ts.txt
node drop.ts put ts.txt
```

---

# Step 5 - Python

```bash
uv init --bare --name cairn-drop-py python
cd python
uv add boto3
```

Create `drop.py`:

```python
import os
import sys
from pathlib import Path

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

BUCKET = "drop"

s3 = boto3.client(
    "s3",
    endpoint_url=os.getenv("CAIRN_URL", "http://localhost:7373"),
    region_name="us-east-1",
    aws_access_key_id=os.getenv("CAIRN_ACCESS_KEY", "cairn"),
    aws_secret_access_key=os.getenv("CAIRN_SECRET_KEY", "cairnadmin"),
    config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
)


def ensure_bucket() -> None:
    try:
        s3.head_bucket(Bucket=BUCKET)
    except ClientError as err:
        if err.response["ResponseMetadata"]["HTTPStatusCode"] != 404:
            raise
        s3.create_bucket(Bucket=BUCKET)


def main(args: list[str]) -> int:
    ensure_bucket()
    match args:
        case ["put", path]:
            name = Path(path).name
            s3.upload_file(path, BUCKET, name)
            print(f"stored {name}")
        case ["ls"]:
            for page in s3.get_paginator("list_objects_v2").paginate(Bucket=BUCKET):
                for obj in page.get("Contents", []):
                    print(f"{obj['Size']}\t{obj['Key']}")
        case ["share", name]:
            print(s3.generate_presigned_url("get_object", Params={"Bucket": BUCKET, "Key": name}, ExpiresIn=3600))
        case ["rm", name]:
            s3.delete_object(Bucket=BUCKET, Key=name)
            print(f"removed {name}")
        case _:
            print("usage: drop put <file> | ls | share <name> | rm <name>", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
```

```bash
echo "hello from python" > py.txt
uv run drop.py put py.txt
```

---

# Step 6 - Using them together

The bucket doesn't care which language wrote a file, so any app can read what another one stored:

```bash
node drop.ts ls
# 18	net.txt
# 18	py.txt
# 14	ts.txt

curl "$(uv run drop.py share net.txt)"
# hello from dotnet
```

The shared link needs no credentials. The signature in the URL grants access to that one file until it expires.

Here are the same steps run from the top folder of the example project:

![Terminal output of the three apps each storing a file, then listing and sharing them](../../images/cairn-clients.png)

The files are in the console too:

![The drop bucket in the Cairn console, listing the three files](../../images/cairn-drop.png)

---

# Before you use this for real

- **Create a separate user.** These apps use the root credentials to keep the example short. Cairn has users and bucket policies, so give each app its own.
- **Turn on TLS** before you listen on anything other than localhost.
- **Take backups.** One Cairn server is one copy of your data. Cairn's own README recommends backups and disk redundancy because replication can lag.
- **Names can collide.** Storing a second `report.pdf` replaces the first. Turn on versioning if that matters to you.

Moving these apps to Amazon S3 or another S3-compatible store should only need a new endpoint, region and credentials.
