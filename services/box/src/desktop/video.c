// The screen as H.264, for a device that can decode it. Waits for the screen to change, and writes the new picture as
// VNC's "Open H.264" encoding. The box (video.ts) says when the next picture may go and how large it may be, so nothing
// piles up on the way and a still screen costs nothing.
//
//   in:  32-bit numbers in the machine's byte order: 0 lets one more picture go, any other is the most kbit one may take
//   out: a 32-bit length in the network's byte order, then a FramebufferUpdate that long
//
// A moving picture is coarse. Once it rests, it follows again a few rows at a time, sharp.
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XShm.h>
#include <X11/extensions/Xdamage.h>
#include <arpa/inet.h>
#include <errno.h>
#include <libyuv.h>
#include <poll.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ipc.h>
#include <sys/shm.h>
#include <time.h>
#include <unistd.h>
#include <x264.h>

enum {
  BLOCK = 16,
  MOST_THREADS = 8,
  THREAD_PIXELS = 500000,
  CONVERTING_THREADS = 4,
  FRAMES_PER_SECOND = 60,
  RESTS_AFTER_MS = 120,
  FIRST_KBITS = 800,
  NO_KBITS_LIMIT = 200000,
  // What sharp text comes to at most.
  BITS_PER_PIXEL = 4,
  ENCODING_H264 = 50,
  ENCODING_DESKTOP_SIZE = -223,
};
static const float COARSE = 26;
static const int SHARP_QP = 22;
// Raises a block's quantizer so far that the encoder leaves it as it is.
static const float LEAVE = 51;

static Display *display;
static Window root;
static Damage damage;
static XserverRegion region;
static XShmSegmentInfo memory;
static XImage *image;
static x264_t *encoder;
static x264_param_t param;
static x264_picture_t picture;
static uint8_t *unchanged;
static float *raised;
static bool *coarse;
static int width, height, across, down, sharp_rows, kbits = FIRST_KBITS;
static bool resized = true, fresh;

static int64_t now(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

static void fail(const char *what) {
  fprintf(stderr, "%s\n", what);
  exit(1);
}

// The screen may change its size while it is read. The picture is taken again then.
static int ignore(Display *d, XErrorEvent *e) {
  (void)d, (void)e;
  return 0;
}

static void limit(int most) {
  param.rc.i_vbv_buffer_size = most;
  param.rc.i_vbv_max_bitrate = most * FRAMES_PER_SECOND;
}

static void open_encoder(void) {
  int threads = (width * height + THREAD_PIXELS - 1) / THREAD_PIXELS;
  x264_param_default_preset(&param, "ultrafast", "zerolatency");
  param.i_log_level = X264_LOG_ERROR;
  param.i_threads = threads > MOST_THREADS ? MOST_THREADS : threads;
  param.i_width = (width + 1) & ~1;
  param.i_height = (height + 1) & ~1;
  param.i_csp = X264_CSP_I420;
  param.i_keyint_max = X264_KEYINT_MAX_INFINITE;
  param.i_fps_num = FRAMES_PER_SECOND;
  param.i_fps_den = 1;
  param.analyse.b_mb_info = 1;
  // Far enough to find where a scrolled page went.
  param.analyse.i_me_method = X264_ME_UMH;
  param.analyse.i_me_range = 64;
  param.rc.i_rc_method = X264_RC_CRF;
  param.rc.f_rf_constant = COARSE;
  param.vui.b_fullrange = 1;
  param.vui.i_colorprim = 1;
  param.vui.i_transfer = 13;
  param.vui.i_colmatrix = 6;
  // On, and of no strength: only what `raised` says.
  param.rc.i_aq_mode = X264_AQ_VARIANCE;
  param.rc.f_aq_strength = 0;
  limit(kbits);
  encoder = x264_encoder_open(&param);
  if (!encoder || x264_picture_alloc(&picture, param.i_csp, param.i_width, param.i_height)) fail("no encoder");
}

static void end_picture(void) {
  if (!encoder) return;
  x264_encoder_close(encoder);
  x264_picture_clean(&picture);
  free(unchanged);
  free(raised);
  free(coarse);
  image->data = NULL;
  XDestroyImage(image);
  XShmDetach(display, &memory);
  shmdt(memory.shmaddr);
  encoder = NULL;
}

// Begins anew when the screen has another size than before.
static void fit_screen(void) {
  XWindowAttributes is;
  XGetWindowAttributes(display, root, &is);
  if (encoder && is.width == width && is.height == height) return;
  end_picture();
  width = is.width;
  height = is.height;
  across = (width + BLOCK - 1) / BLOCK;
  down = (height + BLOCK - 1) / BLOCK;

  memory.shmid = shmget(IPC_PRIVATE, (size_t)width * height * 4, IPC_CREAT | 0600);
  if (memory.shmid < 0) fail("no shared memory");
  memory.shmaddr = shmat(memory.shmid, NULL, 0);
  memory.readOnly = False;
  XShmAttach(display, &memory);
  XSync(display, False);
  shmctl(memory.shmid, IPC_RMID, NULL);
  image = XShmCreateImage(display, is.visual, is.depth, ZPixmap, memory.shmaddr, &memory, width, height);
  if (!image || image->bits_per_pixel != 32) fail("the display has other colors");
  unchanged = malloc((size_t)across * down);
  raised = malloc((size_t)across * down * sizeof *raised);
  coarse = calloc(down, sizeof *coarse);
  open_encoder();
  fresh = true;
}

static int least(int a, int b) { return a < b ? a : b; }
static int most(int a, int b) { return a > b ? a : b; }

static void leave_all(void) {
  memset(unchanged, X264_MBINFO_CONSTANT, (size_t)across * down);
  for (int i = 0; i < across * down; i++) raised[i] = LEAVE;
}

static void mark(int top, int bottom, int left, int right, bool changed) {
  for (int row = top; row < bottom; row++) {
    for (int i = row * across + left; i < row * across + right; i++) raised[i] = 0;
    if (changed) memset(unchanged + row * across + left, 0, right - left);
    coarse[row] = changed;
  }
}

// The next coarse rows, or none.
static int mark_coarse(void) {
  leave_all();
  int sure = most(1, kbits * 1000 / (across * BLOCK * BLOCK * BITS_PER_PIXEL)), rows = 0;
  sharp_rows = least(sure * 2, most(sure, sharp_rows));
  for (int row = 0; row < down && rows < sharp_rows; row++) {
    if (!coarse[row]) continue;
    mark(row, row + 1, 0, across, false);
    rows++;
  }
  return rows;
}

// Reads what changed into the picture, by whole rows of blocks. False when the screen has another size by now.
static bool read_changes(void) {
  leave_all();
  if (fresh) mark(0, down, 0, across, true);
  int first = fresh ? 0 : down, last = fresh ? down : 0, n = 0;
  XDamageSubtract(display, damage, None, region);
  XRectangle *parts = XFixesFetchRegion(display, region, &n);
  for (int i = 0; i < n; i++) {
    int left = parts[i].x / BLOCK, right = least(across, (parts[i].x + parts[i].width + BLOCK - 1) / BLOCK);
    int top = parts[i].y / BLOCK, bottom = least(down, (parts[i].y + parts[i].height + BLOCK - 1) / BLOCK);
    if (left >= right || top >= bottom) continue;
    mark(top, bottom, left, right, true);
    first = least(first, top);
    last = most(last, bottom);
  }
  if (parts) XFree(parts);
  if (first >= last) return true;

  int y = first * BLOCK, stride = image->bytes_per_line;
  image->height = least(height, last * BLOCK) - y;
  image->data = memory.shmaddr + (size_t)y * stride;
  if (!XShmGetImage(display, root, image, 0, y, AllPlanes)) return false;
  uint8_t **to = picture.img.plane;
  int *step = picture.img.i_stride;
#pragma omp parallel for num_threads(CONVERTING_THREADS)
  for (int row = first; row < last; row++) {
    int from = row * BLOCK;
    ARGBToJ420((uint8_t *)memory.shmaddr + (size_t)from * stride, stride, to[0] + from * step[0], step[0],
               to[1] + from / 2 * step[1], step[1], to[2] + from / 2 * step[2], step[2], width, least(BLOCK, height - from));
  }
  return true;
}

static void put(const void *data, size_t bytes) {
  if (fwrite(data, 1, bytes, stdout) != bytes) exit(0);
}

static void put_rect(int32_t encoding) {
  uint16_t place[4] = {0, 0, htons(width), htons(height)};
  int32_t kind = htonl(encoding);
  put(place, sizeof place);
  put(&kind, sizeof kind);
}

// Writes the picture, and returns its size.
static int show(bool sharp) {
  x264_nal_t *parts;
  x264_picture_t out;
  int n;
  picture.i_type = X264_TYPE_AUTO;
  picture.i_qpplus1 = sharp ? SHARP_QP + 1 : X264_QP_AUTO;
  picture.i_pts++;
  picture.prop.mb_info = unchanged;
  picture.prop.quant_offsets = raised;
  int bytes = x264_encoder_encode(encoder, &parts, &n, &picture, &out);
  if (bytes <= 0) fail("the encoder failed");

  uint32_t length = htonl(4 + (fresh ? 12 : 0) + 12 + 8 + bytes);
  uint16_t update[2] = {0, htons(fresh ? 2 : 1)};
  uint32_t head[2] = {htonl(bytes), htonl(fresh)};
  put(&length, sizeof length);
  put(update, sizeof update);
  if (fresh) put_rect(ENCODING_DESKTOP_SIZE);
  put_rect(ENCODING_H264);
  put(head, sizeof head);
  put(parts[0].p_payload, bytes);
  if (fflush(stdout)) exit(0);
  fresh = false;
  return bytes;
}

static void show_sharp(int rows) {
  limit(NO_KBITS_LIMIT);
  x264_encoder_reconfig(encoder, &param);
  int bits = show(true) * 8;
  limit(kbits);
  x264_encoder_reconfig(encoder, &param);
  sharp_rows = least(down, (int)(kbits * 1000LL * rows / bits));
}

int main(void) {
  display = XOpenDisplay(NULL);
  if (!display) fail("no display");
  XSetErrorHandler(ignore);
  root = DefaultRootWindow(display);
  int damage_event, error;
  if (!XDamageQueryExtension(display, &damage_event, &error) || !XShmQueryExtension(display)) fail("the display lacks an extension");
  XSelectInput(display, root, StructureNotifyMask);
  region = XFixesCreateRegion(display, NULL, 0);
  damage = XDamageCreate(display, root, XDamageReportNonEmpty);

  int allowed = 0;
  bool moved = true, rough = false;
  int64_t shown = 0, changed = 0;
  for (;;) {
    while (XPending(display)) {
      XEvent event;
      XNextEvent(display, &event);
      if (event.type == ConfigureNotify) resized = true;
      if (event.type != ConfigureNotify && event.type != damage_event + XDamageNotify) continue;
      moved = true;
      changed = now();
    }
    int wait = -1;
    if (allowed > 0 && (moved || rough)) {
      int64_t due = moved ? shown + 1000 / FRAMES_PER_SECOND : changed + RESTS_AFTER_MS;
      wait = due > now() ? (int)(due - now()) : 0;
    }
    if (wait == 0) {
      shown = now();
      if (resized) fit_screen();
      resized = false;
      if (moved) {
        if (!read_changes()) {
          resized = true;
          continue;
        }
        show(false);
        moved = false;
        rough = true;
      } else {
        int rows = mark_coarse();
        rough = rows > 0;
        if (!rows) continue;
        show_sharp(rows);
      }
      allowed--;
      continue;
    }
    struct pollfd on[2] = {{STDIN_FILENO, POLLIN, 0}, {ConnectionNumber(display), POLLIN, 0}};
    if (poll(on, 2, wait) < 0 && errno != EINTR) fail("poll");
    if (on[1].revents & (POLLHUP | POLLERR)) return 0;
    if (!on[0].revents) continue;
    uint32_t words[256];
    ssize_t got = read(STDIN_FILENO, words, sizeof words);
    if (got <= 0) return 0;
    for (ssize_t i = 0; i < got / 4; i++) {
      if (words[i] == 0) {
        allowed++;
        continue;
      }
      kbits = words[i];
      limit(kbits);
      if (encoder) x264_encoder_reconfig(encoder, &param);
    }
  }
}
