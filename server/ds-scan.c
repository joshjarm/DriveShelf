/*
 * ds-scan: fast multi-threaded read-only directory scanner for DriveShelf.
 * Uses open(O_DIRECTORY|O_NOFOLLOW) + fstatat(AT_SYMLINK_NOFOLLOW) across a
 * pthread pool and streams compact binary records to stdout with strict
 * parent-before-child ordering.
 *
 * Record formats (little-endian):
 *   'D' (1) | parentId (u32) | dirId (u32) | nameLen (u16) | name (UTF-8)
 *   'F' (1) | dirId (u32) | alloc (f64) | size (f64) | mtime (u32) | link (u8)
 *           [if link==1: dev (u64) | ino (u64)] | nameLen (u16) | name (UTF-8)
 *   'E' (1) | dirId (u32) | codeLen (u8) | code (ASCII) | nameLen (u16) | name
 */
#define _GNU_SOURCE
#define _FILE_OFFSET_BITS 64

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <unistd.h>

#define OUT_BUF_CAP   (128 * 1024)
#define OUT_FLUSH_AT  (96 * 1024)
#define MAX_SKIPS     32

typedef struct {
    uint32_t id;
    uint32_t depth;
    char *path;
} WorkItem;

typedef struct {
    WorkItem *items;
    size_t len;
    size_t cap;
} WorkList;

static pthread_mutex_t q_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  q_cv = PTHREAD_COND_INITIALIZER;
static WorkItem *q_items = NULL;
static size_t q_len = 0, q_cap = 0;
static int q_active = 0;
static int q_stop = 0;

static uint32_t next_dir_id = 1;
static pthread_mutex_t out_mu = PTHREAD_MUTEX_INITIALIZER;

static const char *skip_root[MAX_SKIPS];
static int skip_root_n = 0;

/* ---- little-endian buffer helpers ---- */
typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
} OutBuf;

static int write_all(int fd, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        off += (size_t)n;
    }
    return 0;
}

static void out_flush(OutBuf *b) {
    if (b->len == 0) return;
    pthread_mutex_lock(&out_mu);
    int rc = write_all(STDOUT_FILENO, b->data, b->len);
    pthread_mutex_unlock(&out_mu);
    b->len = 0;
    if (rc < 0) {
        pthread_mutex_lock(&q_mu);
        q_stop = 1;
        pthread_cond_broadcast(&q_cv);
        pthread_mutex_unlock(&q_mu);
    }
}

static void out_ensure(OutBuf *b, size_t need) {
    if (b->len + need <= b->cap) return;
    out_flush(b);
    if (need > b->cap) {
        size_t ncap = b->cap ? b->cap : OUT_BUF_CAP;
        while (ncap < need) ncap *= 2;
        uint8_t *p = (uint8_t *)realloc(b->data, ncap);
        if (!p) _exit(2);
        b->data = p;
        b->cap = ncap;
    }
}

static inline void put_u8(OutBuf *b, uint8_t v) {
    b->data[b->len++] = v;
}
static inline void put_u16(OutBuf *b, uint16_t v) {
    b->data[b->len++] = (uint8_t)(v & 0xff);
    b->data[b->len++] = (uint8_t)((v >> 8) & 0xff);
}
static inline void put_u32(OutBuf *b, uint32_t v) {
    b->data[b->len++] = (uint8_t)(v & 0xff);
    b->data[b->len++] = (uint8_t)((v >> 8) & 0xff);
    b->data[b->len++] = (uint8_t)((v >> 16) & 0xff);
    b->data[b->len++] = (uint8_t)((v >> 24) & 0xff);
}
static inline void put_u64(OutBuf *b, uint64_t v) {
    put_u32(b, (uint32_t)(v & 0xffffffffu));
    put_u32(b, (uint32_t)(v >> 32));
}
static inline void put_f64(OutBuf *b, double v) {
    uint64_t u;
    memcpy(&u, &v, sizeof(u));
    put_u64(b, u);
}
static inline void put_bytes(OutBuf *b, const void *src, size_t n) {
    if (n > 0) {
        memcpy(b->data + b->len, src, n);
        b->len += n;
    }
}

static const char *errno_code(int e) {
    switch (e) {
        case EACCES:       return "EACCES";
        case EPERM:        return "EPERM";
        case ENOENT:       return "ENOENT";
        case ENOTDIR:      return "ENOTDIR";
        case ELOOP:        return "ELOOP";
        case EIO:          return "EIO";
        case ENAMETOOLONG: return "ENAMETOOLONG";
        case EMFILE:       return "EMFILE";
        case ENFILE:       return "ENFILE";
        case ENOMEM:       return "ENOMEM";
        default:           return "EERR";
    }
}

static void emit_dir(OutBuf *b, uint32_t parent_id, uint32_t dir_id, const char *name, size_t nlen) {
    if (nlen > 65535) nlen = 65535;
    out_ensure(b, 11 + nlen);
    put_u8(b, 'D');
    put_u32(b, parent_id);
    put_u32(b, dir_id);
    put_u16(b, (uint16_t)nlen);
    put_bytes(b, name, nlen);
}

static void emit_file(OutBuf *b, uint32_t dir_id, const struct stat *st, const char *name, size_t nlen) {
    if (nlen > 65535) nlen = 65535;
    double alloc = (double)st->st_blocks * 512.0;
    double sz = (double)st->st_size;
    if (alloc < 0) alloc = sz;
    uint32_t mt = st->st_mtime > 0 ? (uint32_t)st->st_mtime : 0;
    uint8_t link = st->st_nlink > 1 ? 1 : 0;
    out_ensure(b, 28 + (link ? 16 : 0) + nlen);
    put_u8(b, 'F');
    put_u32(b, dir_id);
    put_f64(b, alloc);
    put_f64(b, sz);
    put_u32(b, mt);
    put_u8(b, link);
    if (link) {
        put_u64(b, (uint64_t)st->st_dev);
        put_u64(b, (uint64_t)st->st_ino);
    }
    put_u16(b, (uint16_t)nlen);
    put_bytes(b, name, nlen);
    if (b->len >= OUT_FLUSH_AT) out_flush(b);
}

static void emit_err(OutBuf *b, uint32_t dir_id, int err, const char *name, size_t nlen) {
    const char *code = errno_code(err);
    size_t clen = strlen(code);
    if (nlen > 65535) nlen = 65535;
    out_ensure(b, 8 + clen + nlen);
    put_u8(b, 'E');
    put_u32(b, dir_id);
    put_u8(b, (uint8_t)clen);
    put_bytes(b, code, clen);
    put_u16(b, (uint16_t)nlen);
    put_bytes(b, name, nlen);
}

static int should_skip(const char *name, uint32_t depth) {
    if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) return 1;
    if (strcmp(name, ".zfs") == 0) return 1;
    if (depth == 0) {
        for (int i = 0; i < skip_root_n; i++) {
            if (strcmp(name, skip_root[i]) == 0) return 1;
        }
    }
    return 0;
}

static void worklist_push(WorkList *wl, uint32_t id, uint32_t depth, char *path) {
    if (wl->len == wl->cap) {
        size_t ncap = wl->cap ? wl->cap * 2 : 32;
        WorkItem *p = (WorkItem *)realloc(wl->items, ncap * sizeof(WorkItem));
        if (!p) _exit(2);
        wl->items = p;
        wl->cap = ncap;
    }
    wl->items[wl->len++] = (WorkItem){ .id = id, .depth = depth, .path = path };
}

static void queue_push_batch(const WorkList *wl) {
    if (wl->len == 0) return;
    pthread_mutex_lock(&q_mu);
    if (q_len + wl->len > q_cap) {
        size_t ncap = q_cap ? q_cap : 256;
        while (ncap < q_len + wl->len) ncap *= 2;
        WorkItem *p = (WorkItem *)realloc(q_items, ncap * sizeof(WorkItem));
        if (!p) _exit(2);
        q_items = p;
        q_cap = ncap;
    }
    memcpy(q_items + q_len, wl->items, wl->len * sizeof(WorkItem));
    q_len += wl->len;
    pthread_cond_broadcast(&q_cv);
    pthread_mutex_unlock(&q_mu);
}

typedef struct {
    uint64_t ino;
    uint32_t name_off;
    uint16_t nlen;
    uint8_t  d_type;
} DirEnt;

typedef struct {
    DirEnt *ents;
    size_t len, cap;
    char *names;
    size_t nlen, ncap;
} DirSnap;

static int cmp_dirent_ino(const void *a, const void *b) {
    uint64_t ia = ((const DirEnt *)a)->ino;
    uint64_t ib = ((const DirEnt *)b)->ino;
    return (ia > ib) - (ia < ib);
}

static void dirsnap_push(DirSnap *ds, uint64_t ino, uint8_t d_type, const char *name, size_t len) {
    if (ds->len == ds->cap) {
        size_t nc = ds->cap ? ds->cap * 2 : 128;
        DirEnt *p = (DirEnt *)realloc(ds->ents, nc * sizeof(DirEnt));
        if (!p) _exit(2);
        ds->ents = p;
        ds->cap = nc;
    }
    if (ds->nlen + len + 1 > ds->ncap) {
        size_t nc = ds->ncap ? ds->ncap * 2 : 4096;
        while (nc < ds->nlen + len + 1) nc *= 2;
        char *p = (char *)realloc(ds->names, nc);
        if (!p) _exit(2);
        ds->names = p;
        ds->ncap = nc;
    }
    uint32_t off = (uint32_t)ds->nlen;
    memcpy(ds->names + off, name, len + 1);
    ds->nlen += len + 1;
    ds->ents[ds->len++] = (DirEnt){ .ino = ino, .name_off = off, .nlen = (uint16_t)(len > 65535 ? 65535 : len), .d_type = d_type };
}

static void scan_one_dir(OutBuf *b, WorkList *pending, DirSnap *snap, const WorkItem *w) {
    pending->len = 0;
    snap->len = 0;
    snap->nlen = 0;
    int fd = open(w->path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        emit_err(b, w->id, errno, "", 0);
        return;
    }
    DIR *dp = fdopendir(fd);
    if (!dp) {
        int e = errno;
        close(fd);
        emit_err(b, w->id, e, "", 0);
        return;
    }

    /* Phase 1: read all entries quickly, then sort by d_ino so ZFS reads dnode blocks sequentially. */
    struct dirent *ent;
    for (;;) {
        errno = 0;
        ent = readdir(dp);
        if (!ent) {
            if (errno != 0) emit_err(b, w->id, errno, "", 0);
            break;
        }
        const char *name = ent->d_name;
        if (should_skip(name, w->depth)) continue;
        dirsnap_push(snap, (uint64_t)ent->d_ino, (uint8_t)ent->d_type, name, strlen(name));
    }

    if (snap->len > 16) {
        qsort(snap->ents, snap->len, sizeof(DirEnt), cmp_dirent_ino);
    }

    /* Phase 2: stat files in ascending inode order and queue subdirectories. */
    size_t base_len = strlen(w->path);
    for (size_t i = 0; i < snap->len; i++) {
        const DirEnt *de = &snap->ents[i];
        const char *name = snap->names + de->name_off;
        size_t nlen = de->nlen;

        int is_dir = 0;
        struct stat st;
        int have_st = 0;

        if (de->d_type == DT_DIR) {
            is_dir = 1;
        } else if (de->d_type == DT_UNKNOWN) {
            if (fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
                emit_err(b, w->id, errno, name, nlen);
                continue;
            }
            have_st = 1;
            is_dir = S_ISDIR(st.st_mode);
        }

        if (is_dir) {
            uint32_t cid = __atomic_fetch_add(&next_dir_id, 1, __ATOMIC_RELAXED);
            emit_dir(b, w->id, cid, name, nlen);
            char *cpath = (char *)malloc(base_len + 1 + nlen + 1);
            if (!cpath) _exit(2);
            memcpy(cpath, w->path, base_len);
            cpath[base_len] = '/';
            memcpy(cpath + base_len + 1, name, nlen + 1);
            worklist_push(pending, cid, w->depth + 1, cpath);
        } else {
            if (!have_st) {
                if (fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
                    emit_err(b, w->id, errno, name, nlen);
                    continue;
                }
            }
            emit_file(b, w->id, &st, name, nlen);
        }
    }

    closedir(dp); /* also closes fd */

    /* Flush before queueing subdirectories so every parent 'D' record precedes any child record. */
    if (pending->len > 0) {
        out_flush(b);
        queue_push_batch(pending);
    }
}

static void *worker_main(void *arg) {
    (void)arg;
    OutBuf ob = { .data = (uint8_t *)malloc(OUT_BUF_CAP), .len = 0, .cap = OUT_BUF_CAP };
    if (!ob.data) _exit(2);
    WorkList pending = { 0 };
    DirSnap snap = { 0 };

    for (;;) {
        pthread_mutex_lock(&q_mu);
        while (q_len == 0 && !q_stop && q_active > 0) {
            pthread_cond_wait(&q_cv, &q_mu);
        }
        if (q_stop || (q_len == 0 && q_active == 0)) {
            pthread_cond_broadcast(&q_cv);
            pthread_mutex_unlock(&q_mu);
            break;
        }
        WorkItem w = q_items[--q_len];
        q_active++;
        pthread_mutex_unlock(&q_mu);

        scan_one_dir(&ob, &pending, &snap, &w);
        free(w.path);

        pthread_mutex_lock(&q_mu);
        q_active--;
        if (q_len == 0 && q_active == 0) pthread_cond_broadcast(&q_cv);
        pthread_mutex_unlock(&q_mu);
    }

    out_flush(&ob);
    free(ob.data);
    free(pending.items);
    free(snap.ents);
    free(snap.names);
    return NULL;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    long cpus = sysconf(_SC_NPROCESSORS_ONLN);
    int threads = (int)(cpus > 0 ? cpus : 8);
    if (threads < 4) threads = 4;
    if (threads > 8) threads = 8;

    const char *root_path = NULL;
    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "-t") == 0 && i + 1 < argc) {
            int t = atoi(argv[++i]);
            if (t >= 1 && t <= 64) threads = t;
        } else if (strcmp(argv[i], "-x") == 0 && i + 1 < argc) {
            if (skip_root_n < MAX_SKIPS) skip_root[skip_root_n++] = argv[++i];
        } else if (!root_path) {
            root_path = argv[i];
        }
    }
    if (!root_path) {
        fprintf(stderr, "usage: ds-scan [-t threads] [-x skip_root_dir]... <dir>\n");
        return 1;
    }

    /* Strip trailing slashes (except "/") */
    size_t rlen = strlen(root_path);
    while (rlen > 1 && root_path[rlen - 1] == '/') rlen--;
    char *rdup = (char *)malloc(rlen + 1);
    if (!rdup) return 2;
    memcpy(rdup, root_path, rlen);
    rdup[rlen] = '\0';

    WorkList init = { 0 };
    worklist_push(&init, 0, 0, rdup);
    queue_push_batch(&init);
    free(init.items);

    pthread_t *tids = (pthread_t *)malloc((size_t)threads * sizeof(pthread_t));
    if (!tids) return 2;
    for (int i = 0; i < threads; i++) {
        if (pthread_create(&tids[i], NULL, worker_main, NULL) != 0) _exit(2);
    }
    for (int i = 0; i < threads; i++) {
        pthread_join(tids[i], NULL);
    }

    free(tids);
    free(q_items);
    return 0;
}
