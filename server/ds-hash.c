/*
 * ds-hash.c - Multi-threaded native BLAKE3-256 file hasher for DriveShelf.
 *
 * Reads tab-separated jobs from stdin:
 *   <index>\t<mode>\t<expected_size>\t<path>\n
 * where <mode> is:
 *   P = partial pre-hash (first 16 KiB + middle 16 KiB + last 16 KiB for files > 64 KiB;
 *       full file for files <= 64 KiB; checks fstat size == expected_size)
 *   F = full-file BLAKE3-256 hash (reads entire file sequentially, 256 KiB buffer)
 *
 * Outputs tab-separated results to stdout (one per job, in any completion order):
 *   OK\t<index>\t<hex64>\t<bytes_read>\t<actual_size>\n
 *   CHG\t<index>\t<actual_size>\n   (size changed during partial pre-hash)
 *   ERR\t<index>\t<errno>\n
 *
 * Zero external dependencies. Standard C11 + POSIX threads.
 * Compiled inside the Docker image with -O3 -pthread.
 */

#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define B3_OUT_LEN   32
#define B3_BLOCK_LEN 64
#define B3_CHUNK_LEN 1024

#define B3_CHUNK_START 1u
#define B3_CHUNK_END   2u
#define B3_PARENT      4u
#define B3_ROOT        8u

#define PARTIAL_SLICE     16384u
#define PARTIAL_THRESHOLD 65536u
#define READ_BUF_SIZE     262144u

static const uint32_t B3_IV[8] = {
    0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
    0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
};

static const uint8_t MSG_SCHEDULE[7][16] = {
    { 0,  1,  2,  3,  4,  5,  6,  7,  8,  9, 10, 11, 12, 13, 14, 15},
    { 2,  6,  3, 10,  7,  0,  4, 13,  1, 11, 12,  5,  9, 14, 15,  8},
    { 3,  4, 10, 12, 13,  2,  7, 14,  6,  5,  9,  0, 11, 15,  8,  1},
    {10,  7, 12,  9, 14,  3, 13, 15,  4,  0, 11,  2,  5,  8,  1,  6},
    {12, 13,  9, 11, 15, 10, 14,  8,  7,  2,  5,  3,  0,  1,  6,  4},
    { 9, 14, 11,  5,  8, 12, 15,  1, 13,  3,  0, 10,  2,  6,  4,  7},
    {11, 15,  5,  0,  1,  9,  8,  6, 14, 10,  2, 12,  3,  4,  7, 13}
};

static inline uint32_t rotr32(uint32_t x, unsigned n) {
    return (x >> n) | (x << (32u - n));
}

static inline uint32_t load_le32(const uint8_t *p) {
    return ((uint32_t)p[0]) |
           ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) |
           ((uint32_t)p[3] << 24);
}

static inline void store_le32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xffu);
    p[1] = (uint8_t)((v >> 8) & 0xffu);
    p[2] = (uint8_t)((v >> 16) & 0xffu);
    p[3] = (uint8_t)((v >> 24) & 0xffu);
}

#define B3_G(a, b, c, d, mx, my) do { \
    (a) = (a) + (b) + (mx);           \
    (d) = rotr32((d) ^ (a), 16);      \
    (c) = (c) + (d);                  \
    (b) = rotr32((b) ^ (c), 12);      \
    (a) = (a) + (b) + (my);           \
    (d) = rotr32((d) ^ (a), 8);       \
    (c) = (c) + (d);                  \
    (b) = rotr32((b) ^ (c), 7);       \
} while (0)

static void b3_compress(const uint32_t cv[8], const uint32_t m[16],
                        uint64_t counter, uint32_t block_len, uint32_t flags,
                        uint32_t out[8]) {
    uint32_t s0 = cv[0], s1 = cv[1], s2 = cv[2], s3 = cv[3];
    uint32_t s4 = cv[4], s5 = cv[5], s6 = cv[6], s7 = cv[7];
    uint32_t s8 = B3_IV[0], s9 = B3_IV[1], s10 = B3_IV[2], s11 = B3_IV[3];
    uint32_t s12 = (uint32_t)counter;
    uint32_t s13 = (uint32_t)(counter >> 32);
    uint32_t s14 = block_len;
    uint32_t s15 = flags;

    for (int r = 0; r < 7; r++) {
        const uint8_t *p = MSG_SCHEDULE[r];
        B3_G(s0, s4, s8,  s12, m[p[0]],  m[p[1]]);
        B3_G(s1, s5, s9,  s13, m[p[2]],  m[p[3]]);
        B3_G(s2, s6, s10, s14, m[p[4]],  m[p[5]]);
        B3_G(s3, s7, s11, s15, m[p[6]],  m[p[7]]);
        B3_G(s0, s5, s10, s15, m[p[8]],  m[p[9]]);
        B3_G(s1, s6, s11, s12, m[p[10]], m[p[11]]);
        B3_G(s2, s7, s8,  s13, m[p[12]], m[p[13]]);
        B3_G(s3, s4, s9,  s14, m[p[14]], m[p[15]]);
    }

    out[0] = s0 ^ s8;
    out[1] = s1 ^ s9;
    out[2] = s2 ^ s10;
    out[3] = s3 ^ s11;
    out[4] = s4 ^ s12;
    out[5] = s5 ^ s13;
    out[6] = s6 ^ s14;
    out[7] = s7 ^ s15;
}

typedef struct {
    uint32_t cv[8];
    uint64_t chunk_counter;
    uint8_t  block[B3_BLOCK_LEN];
    uint8_t  block_len;
    uint8_t  blocks_compressed;
    uint32_t cv_stack[54][8];
    uint8_t  cv_stack_len;
} B3Hasher;

static void b3_init(B3Hasher *h) {
    memcpy(h->cv, B3_IV, sizeof(B3_IV));
    h->chunk_counter = 0;
    h->block_len = 0;
    h->blocks_compressed = 0;
    h->cv_stack_len = 0;
}

static inline size_t b3_chunk_len(const B3Hasher *h) {
    return (size_t)h->blocks_compressed * B3_BLOCK_LEN + (size_t)h->block_len;
}

static void b3_bytes_to_words(const uint8_t block[B3_BLOCK_LEN], uint32_t words[16]) {
    for (int i = 0; i < 16; i++) words[i] = load_le32(block + i * 4);
}

static void b3_add_chunk_cv(B3Hasher *h, uint32_t new_cv[8], uint64_t total_chunks) {
    uint32_t parent_words[16];
    while ((total_chunks & 1u) == 0u) {
        h->cv_stack_len--;
        memcpy(parent_words, h->cv_stack[h->cv_stack_len], 32);
        memcpy(parent_words + 8, new_cv, 32);
        b3_compress(B3_IV, parent_words, 0, B3_BLOCK_LEN, B3_PARENT, new_cv);
        total_chunks >>= 1;
    }
    memcpy(h->cv_stack[h->cv_stack_len], new_cv, 32);
    h->cv_stack_len++;
}

static void b3_update(B3Hasher *h, const uint8_t *input, size_t len) {
    uint32_t words[16];
    uint32_t tmp_cv[8];
    while (len > 0) {
        if (b3_chunk_len(h) == B3_CHUNK_LEN) {
            b3_bytes_to_words(h->block, words);
            uint32_t start_flag = (h->blocks_compressed == 0) ? B3_CHUNK_START : 0u;
            b3_compress(h->cv, words, h->chunk_counter, h->block_len,
                        start_flag | B3_CHUNK_END, tmp_cv);
            uint64_t total_chunks = h->chunk_counter + 1u;
            b3_add_chunk_cv(h, tmp_cv, total_chunks);
            memcpy(h->cv, B3_IV, sizeof(B3_IV));
            h->chunk_counter = total_chunks;
            h->block_len = 0;
            h->blocks_compressed = 0;
        }

        size_t want = B3_CHUNK_LEN - b3_chunk_len(h);
        size_t take = len < want ? len : want;
        size_t pos = 0;
        while (pos < take) {
            if (h->block_len == B3_BLOCK_LEN) {
                b3_bytes_to_words(h->block, words);
                uint32_t start_flag = (h->blocks_compressed == 0) ? B3_CHUNK_START : 0u;
                b3_compress(h->cv, words, h->chunk_counter, B3_BLOCK_LEN,
                            start_flag, h->cv);
                h->blocks_compressed++;
                h->block_len = 0;
            }
            size_t bwant = B3_BLOCK_LEN - h->block_len;
            size_t btake = (take - pos) < bwant ? (take - pos) : bwant;
            memcpy(h->block + h->block_len, input + pos, btake);
            h->block_len = (uint8_t)(h->block_len + btake);
            pos += btake;
        }
        input += take;
        len -= take;
    }
}

static void b3_finalize_hex(B3Hasher *h, char hex[65]) {
    static const char H[] = "0123456789abcdef";
    uint32_t words[16];
    uint32_t out_cv[8];
    uint32_t cur_cv[8];

    if (h->block_len < B3_BLOCK_LEN) {
        memset(h->block + h->block_len, 0, B3_BLOCK_LEN - h->block_len);
    }
    b3_bytes_to_words(h->block, words);
    memcpy(cur_cv, h->cv, 32);
    uint64_t counter = h->chunk_counter;
    uint32_t b_len = h->block_len;
    uint32_t flags = ((h->blocks_compressed == 0) ? B3_CHUNK_START : 0u) | B3_CHUNK_END;

    int rem = (int)h->cv_stack_len;
    while (rem > 0) {
        b3_compress(cur_cv, words, counter, b_len, flags, out_cv);
        rem--;
        memcpy(words, h->cv_stack[rem], 32);
        memcpy(words + 8, out_cv, 32);
        memcpy(cur_cv, B3_IV, 32);
        counter = 0;
        b_len = B3_BLOCK_LEN;
        flags = B3_PARENT;
    }
    b3_compress(cur_cv, words, counter, b_len, flags | B3_ROOT, out_cv);

    uint8_t out_bytes[32];
    for (int i = 0; i < 8; i++) store_le32(out_bytes + i * 4, out_cv[i]);
    for (int i = 0; i < 32; i++) {
        hex[i * 2]     = H[out_bytes[i] >> 4];
        hex[i * 2 + 1] = H[out_bytes[i] & 0x0fu];
    }
    hex[64] = '\0';
}

/* ---------- Worker pool ---------- */

typedef struct {
    long long idx;
    char mode;
    long long expected_size;
    char *path;
} Job;

static Job *g_jobs = NULL;
static size_t g_jobs_len = 0;
static size_t g_jobs_cap = 0;
static size_t g_next_job = 0;
static pthread_mutex_t g_job_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_mutex_t g_out_mu = PTHREAD_MUTEX_INITIALIZER;

static int pread_exact(int fd, uint8_t *buf, size_t want, off_t off, size_t *got_out) {
    size_t got = 0;
    while (got < want) {
        ssize_t n = pread(fd, buf + got, want - got, off + (off_t)got);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) break;
        got += (size_t)n;
    }
    *got_out = got;
    return 0;
}

static void process_job(const Job *j, uint8_t *buf) {
    int fd = open(j->path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) {
        int e = errno;
        pthread_mutex_lock(&g_out_mu);
        printf("ERR\t%lld\t%d\n", j->idx, e);
        fflush(stdout);
        pthread_mutex_unlock(&g_out_mu);
        return;
    }

    struct stat st;
    if (fstat(fd, &st) != 0) {
        int e = errno;
        close(fd);
        pthread_mutex_lock(&g_out_mu);
        printf("ERR\t%lld\t%d\n", j->idx, e);
        fflush(stdout);
        pthread_mutex_unlock(&g_out_mu);
        return;
    }

    long long actual_size = (long long)st.st_size;
    if (j->mode == 'P' && j->expected_size >= 0 && actual_size != j->expected_size) {
        close(fd);
        pthread_mutex_lock(&g_out_mu);
        printf("CHG\t%lld\t%lld\n", j->idx, actual_size);
        fflush(stdout);
        pthread_mutex_unlock(&g_out_mu);
        return;
    }

    B3Hasher h;
    b3_init(&h);
    unsigned long long bytes_read = 0;

    if (j->mode == 'P' && (unsigned long long)actual_size > PARTIAL_THRESHOLD) {
        off_t offsets[3];
        offsets[0] = 0;
        offsets[1] = (off_t)(((unsigned long long)actual_size - PARTIAL_SLICE) / 2ULL);
        offsets[2] = (off_t)((unsigned long long)actual_size - PARTIAL_SLICE);
        for (int s = 0; s < 3; s++) {
            size_t got = 0;
            if (pread_exact(fd, buf, PARTIAL_SLICE, offsets[s], &got) != 0) {
                int e = errno;
                close(fd);
                pthread_mutex_lock(&g_out_mu);
                printf("ERR\t%lld\t%d\n", j->idx, e);
                fflush(stdout);
                pthread_mutex_unlock(&g_out_mu);
                return;
            }
            if (got > 0) {
                b3_update(&h, buf, got);
                bytes_read += got;
            }
        }
    } else {
#ifdef POSIX_FADV_SEQUENTIAL
        (void)posix_fadvise(fd, 0, 0, POSIX_FADV_SEQUENTIAL);
#endif
        for (;;) {
            ssize_t n = read(fd, buf, READ_BUF_SIZE);
            if (n < 0) {
                if (errno == EINTR) continue;
                int e = errno;
                close(fd);
                pthread_mutex_lock(&g_out_mu);
                printf("ERR\t%lld\t%d\n", j->idx, e);
                fflush(stdout);
                pthread_mutex_unlock(&g_out_mu);
                return;
            }
            if (n == 0) break;
            b3_update(&h, buf, (size_t)n);
            bytes_read += (unsigned long long)n;
        }
    }

    close(fd);
    char hex[65];
    b3_finalize_hex(&h, hex);
    pthread_mutex_lock(&g_out_mu);
    printf("OK\t%lld\t%s\t%llu\t%lld\n", j->idx, hex, bytes_read, actual_size);
    fflush(stdout);
    pthread_mutex_unlock(&g_out_mu);
}

static void *worker_fn(void *arg) {
    (void)arg;
    uint8_t *buf = (uint8_t *)malloc(READ_BUF_SIZE);
    if (!buf) return NULL;
    for (;;) {
        pthread_mutex_lock(&g_job_mu);
        size_t i = g_next_job;
        if (i < g_jobs_len) g_next_job++;
        pthread_mutex_unlock(&g_job_mu);
        if (i >= g_jobs_len) break;
        process_job(&g_jobs[i], buf);
    }
    free(buf);
    return NULL;
}

static int default_threads(void) {
    long n = sysconf(_SC_NPROCESSORS_ONLN);
    if (n < 2) n = 2;
    if (n > 4) n = 4; /* 4 threads keeps spinning HDDs / RAIDZ near peak throughput without thrashing */
    return (int)n;
}

static void usage(void) {
    fprintf(stderr, "usage: ds-hash [--threads N] | --selftest\n");
}

static int selftest(void) {
    /* Official BLAKE3 test vectors: "", "abc", 1025-byte 0..250 repeating pattern */
    char hex[65];
    B3Hasher h;

    b3_init(&h);
    b3_finalize_hex(&h, hex);
    if (strcmp(hex, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262") != 0) {
        fprintf(stderr, "selftest empty mismatch: %s\n", hex);
        return 1;
    }

    b3_init(&h);
    b3_update(&h, (const uint8_t *)"abc", 3);
    b3_finalize_hex(&h, hex);
    if (strcmp(hex, "6437b3ac38465133ffb63b75273a8db548c558465d79db03fd359c6cd5bd9d85") != 0) {
        fprintf(stderr, "selftest abc mismatch: %s\n", hex);
        return 1;
    }

    /* Official BLAKE3 1025-byte vector: byte[i] = i % 251 */
    uint8_t v1025[1025];
    for (int i = 0; i < 1025; i++) v1025[i] = (uint8_t)(i % 251);
    b3_init(&h);
    b3_update(&h, v1025, sizeof(v1025));
    b3_finalize_hex(&h, hex);
    if (strcmp(hex, "d00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444") != 0) {
        fprintf(stderr, "selftest 1025 mismatch: %s\n", hex);
        return 1;
    }

    printf("OK\n");
    return 0;
}

int main(int argc, char **argv) {
    int threads = default_threads();
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--selftest") == 0) {
            return selftest();
        } else if (strcmp(argv[i], "--threads") == 0 && i + 1 < argc) {
            threads = atoi(argv[++i]);
            if (threads < 1) threads = 1;
            if (threads > 16) threads = 16;
        } else {
            usage();
            return 2;
        }
    }

    char *line = NULL;
    size_t cap = 0;
    ssize_t n;
    while ((n = getline(&line, &cap, stdin)) >= 0) {
        while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r')) line[--n] = '\0';
        if (n == 0) continue;
        char *t1 = strchr(line, '\t');
        if (!t1) continue;
        *t1 = '\0';
        char *t2 = strchr(t1 + 1, '\t');
        if (!t2) continue;
        *t2 = '\0';
        char *t3 = strchr(t2 + 1, '\t');
        if (!t3) continue;
        *t3 = '\0';

        if (g_jobs_len == g_jobs_cap) {
            size_t nc = g_jobs_cap ? g_jobs_cap * 2 : 256;
            Job *nj = (Job *)realloc(g_jobs, nc * sizeof(Job));
            if (!nj) {
                fprintf(stderr, "out of memory\n");
                return 1;
            }
            g_jobs = nj;
            g_jobs_cap = nc;
        }
        Job *j = &g_jobs[g_jobs_len++];
        j->idx = strtoll(line, NULL, 10);
        j->mode = t1[1];
        j->expected_size = strtoll(t2 + 1, NULL, 10);
        j->path = strdup(t3 + 1);
        if (!j->path) return 1;
    }
    free(line);

    if (g_jobs_len == 0) return 0;
    if ((size_t)threads > g_jobs_len) threads = (int)g_jobs_len;

    if (threads == 1) {
        worker_fn(NULL);
    } else {
        pthread_t *tids = (pthread_t *)malloc((size_t)threads * sizeof(pthread_t));
        if (!tids) return 1;
        for (int i = 0; i < threads; i++) {
            pthread_create(&tids[i], NULL, worker_fn, NULL);
        }
        for (int i = 0; i < threads; i++) {
            pthread_join(tids[i], NULL);
        }
        free(tids);
    }

    for (size_t i = 0; i < g_jobs_len; i++) free(g_jobs[i].path);
    free(g_jobs);
    return 0;
}
