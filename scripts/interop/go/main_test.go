// Interop with two real Go S3 clients against a running lv-s3 (the objstore-client shape Corenty uses):
// aws-sdk-go-v2 (SigV4, path-style) and minio-go. Run through scripts/interop/go/run.sh.
package interop

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"sync"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/aws/aws-sdk-go-v2/service/s3/types"
	"github.com/minio/minio-go/v7"
	mcreds "github.com/minio/minio-go/v7/pkg/credentials"
)

var (
	endpoint = os.Getenv("LVS3_ENDPOINT") // http://127.0.0.1:19000
	ak       = os.Getenv("LVS3_AK")
	sk       = os.Getenv("LVS3_SK")
	bucket   = os.Getenv("LVS3_BUCKET")
	other    = os.Getenv("LVS3_OTHER_BUCKET") // a bucket the account may NOT use
)

func md5hex(b []byte) string { s := md5.Sum(b); return hex.EncodeToString(s[:]) }

func awsClient(t *testing.T) *s3.Client {
	cfg, err := config.LoadDefaultConfig(context.Background(), config.WithRegion("us-east-1"),
		config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(ak, sk, "")))
	if err != nil {
		t.Fatal(err)
	}
	return s3.NewFromConfig(cfg, func(o *s3.Options) {
		o.BaseEndpoint = aws.String(endpoint)
		o.UsePathStyle = true
		o.RequestChecksumCalculation = aws.RequestChecksumCalculationWhenRequired
		o.ResponseChecksumValidation = aws.ResponseChecksumValidationWhenRequired
	})
}

func TestAwsSdkGoV2(t *testing.T) {
	ctx := context.Background()
	c := awsClient(t)
	data := make([]byte, 6<<20)
	_, _ = rand.Read(data)
	key := "go/aws/blob"

	put, err := c.PutObject(ctx, &s3.PutObjectInput{Bucket: &bucket, Key: &key, Body: bytes.NewReader(data)})
	if err != nil {
		t.Fatal("put:", err)
	}
	if *put.ETag != `"`+md5hex(data)+`"` {
		t.Fatalf("put etag %s", *put.ETag)
	}
	head, err := c.HeadObject(ctx, &s3.HeadObjectInput{Bucket: &bucket, Key: &key})
	if err != nil || *head.ETag != *put.ETag || *head.ContentLength != int64(len(data)) {
		t.Fatalf("head %v %v", head, err)
	}
	rng := "bytes=100-199"
	g, err := c.GetObject(ctx, &s3.GetObjectInput{Bucket: &bucket, Key: &key, Range: &rng})
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(g.Body)
	if !bytes.Equal(b, data[100:200]) || *g.ContentRange != fmt.Sprintf("bytes 100-199/%d", len(data)) {
		t.Fatalf("range %d %v", len(b), g.ContentRange)
	}

	// copy, then multipart built with UploadPartCopy (registry blob commit), then list uploads, abort
	dst := "go/aws/copy"
	if _, err := c.CopyObject(ctx, &s3.CopyObjectInput{Bucket: &bucket, Key: &dst, CopySource: aws.String(bucket + "/" + key)}); err != nil {
		t.Fatal("copy:", err)
	}
	mk := "go/aws/mpc"
	mp, err := c.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &bucket, Key: &mk})
	if err != nil {
		t.Fatal(err)
	}
	var parts []types.CompletedPart
	for i, r := range []string{"bytes=0-2999999", "bytes=3000000-6291455"} {
		n := int32(i + 1)
		up, err := c.UploadPartCopy(ctx, &s3.UploadPartCopyInput{Bucket: &bucket, Key: &mk, UploadId: mp.UploadId, PartNumber: &n,
			CopySource: aws.String(bucket + "/" + key), CopySourceRange: aws.String(r)})
		if err != nil {
			t.Fatal("upload part copy:", err)
		}
		parts = append(parts, types.CompletedPart{PartNumber: &n, ETag: up.CopyPartResult.ETag})
	}
	if _, err := c.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{Bucket: &bucket, Key: &mk, UploadId: mp.UploadId,
		MultipartUpload: &types.CompletedMultipartUpload{Parts: parts}}); err != nil {
		t.Fatal("complete:", err)
	}
	got, _ := c.GetObject(ctx, &s3.GetObjectInput{Bucket: &bucket, Key: &mk})
	gb, _ := io.ReadAll(got.Body)
	if !bytes.Equal(gb, data) {
		t.Fatal("multipart-by-copy differs")
	}

	open, _ := c.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{Bucket: &bucket, Key: aws.String("go/aws/open")})
	lm, err := c.ListMultipartUploads(ctx, &s3.ListMultipartUploadsInput{Bucket: &bucket, Prefix: aws.String("go/aws/")})
	if err != nil || len(lm.Uploads) != 1 || *lm.Uploads[0].UploadId != *open.UploadId {
		t.Fatalf("list uploads %v %v", lm, err)
	}
	if _, err := c.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{Bucket: &bucket, Key: aws.String("go/aws/open"), UploadId: open.UploadId}); err != nil {
		t.Fatal(err)
	}

	// DeleteObjects quiet
	del, err := c.DeleteObjects(ctx, &s3.DeleteObjectsInput{Bucket: &bucket, Delete: &types.Delete{Quiet: aws.Bool(true),
		Objects: []types.ObjectIdentifier{{Key: &key}, {Key: &dst}, {Key: &mk}}}})
	if err != nil || len(del.Deleted) != 0 || len(del.Errors) != 0 {
		t.Fatalf("delete objects %v %v", del, err)
	}

	// scope abuse: a bucket the account is not allowed to use
	if _, err := c.CopyObject(ctx, &s3.CopyObjectInput{Bucket: &bucket, Key: aws.String("go/stolen"), CopySource: aws.String(other + "/anything")}); err == nil {
		t.Fatal("copy from a foreign bucket must be refused")
	}
}

func TestMinioGo(t *testing.T) {
	ctx := context.Background()
	host := endpoint[len("http://"):]
	mc, err := minio.New(host, &minio.Options{Creds: mcreds.NewStaticV4(ak, sk, ""), Secure: false, Region: "us-east-1", BucketLookup: minio.BucketLookupPath})
	if err != nil {
		t.Fatal(err)
	}
	data := make([]byte, 12<<20)
	_, _ = rand.Read(data)
	info, err := mc.PutObject(ctx, bucket, "go/minio/big", bytes.NewReader(data), int64(len(data)), minio.PutObjectOptions{PartSize: 5 << 20})
	if err != nil {
		t.Fatal("put (multipart):", err)
	}
	if info.ETag == "" {
		t.Fatal("no etag")
	}
	st, err := mc.StatObject(ctx, bucket, "go/minio/big", minio.StatObjectOptions{})
	if err != nil || st.Size != int64(len(data)) || st.ETag != info.ETag {
		t.Fatalf("stat %v %v", st, err)
	}
	opts := minio.GetObjectOptions{}
	_ = opts.SetRange(1000, 1999)
	o, err := mc.GetObject(ctx, bucket, "go/minio/big", opts)
	if err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(o)
	if err != nil || !bytes.Equal(b, data[1000:2000]) {
		t.Fatalf("range %d %v", len(b), err)
	}
	// server-side copy (ComposeObject uses UploadPartCopy for > 5 GiB, CopyObject otherwise)
	if _, err := mc.CopyObject(ctx, minio.CopyDestOptions{Bucket: bucket, Object: "go/minio/copy"}, minio.CopySrcOptions{Bucket: bucket, Object: "go/minio/big"}); err != nil {
		t.Fatal("copy:", err)
	}
	n := 0
	for obj := range mc.ListObjects(ctx, bucket, minio.ListObjectsOptions{Prefix: "go/minio/", Recursive: true}) {
		if obj.Err != nil {
			t.Fatal(obj.Err)
		}
		n++
	}
	if n != 2 {
		t.Fatalf("listed %d", n)
	}
	// parallel multipart uploads with minio-go
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, e := mc.PutObject(ctx, bucket, fmt.Sprintf("go/minio/par%d", i), bytes.NewReader(data[:11<<20]), 11<<20, minio.PutObjectOptions{PartSize: 5 << 20})
			errs <- e
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatal("parallel put:", e)
		}
	}
	for obj := range mc.ListObjects(ctx, bucket, minio.ListObjectsOptions{Prefix: "go/minio/", Recursive: true}) {
		_ = mc.RemoveObject(ctx, bucket, obj.Key, minio.RemoveObjectOptions{})
	}
	for mu := range mc.ListIncompleteUploads(ctx, bucket, "go/", true) {
		if mu.Err != nil {
			t.Fatal("list incomplete:", mu.Err)
		}
	}
}
