// The screen as H.264, for a device that can decode it. Waits for the screen to change, and writes the new picture as
// VNC's "Open H.264" encoding. The box (video.ts) says when the next picture may go and how large it may be, so nothing
// piles up on the way and a still screen costs nothing.
//
//   in:  32-bit numbers in the machine's byte order: 0 lets one more picture go, 1 says that the device moves the
//        pointer, any other is the kbit that one of many pictures in a row may take
//   out: a 32-bit length in the network's byte order, then a FramebufferUpdate that long
//
// What moves is coarse. What rests follows again in parts, sharp, also while something else still moves. The first picture
// after the line was quiet may be much larger than those in a row, so that a page that opens is readable at once.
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
  POINTER_EVERY_MS = 33,
  SETTLES_MS = 80,
  SETTLES_BY_MS = 400,
  HELD_MS = 1000,
  FIRST_KBITS = 800,
  QUIET_MS = 200,
  FIRST_IS_LARGER = 8,
  NO_KBITS_LIMIT = 200000,
  // What sharp text comes to at most.
  BITS_PER_PIXEL = 4,
  // A plain part says little of the next, so not much more follows it at once.
  SHARP_GROWTH = 4,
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
// When a block that is still coarse changed last, or 0.
static int64_t *coarse;
// How many blocks the next picture is about.
static int marked;
static int width, height, across, down, sharp_blocks, kbits = FIRST_KBITS;
// When much of the screen last changed, and took a good part of what it may.
static int64_t busy;
// The screen may have another size, all of it is to be read again, and the picture is the first of its size.
static bool resized = true, all, fresh;
// The device draws the pointer it moves itself. Once anyone else moves it, it is part of the picture.
static XFixesCursorImage *pointer;
static XRectangle drawn;
static bool pointing;
static int64_t held;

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
  if (encoder) x264_encoder_reconfig(encoder, &param);
}

static int most_kbits(void) { return now() - busy < QUIET_MS ? kbits : kbits * FIRST_IS_LARGER; }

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
  // For what `raised` says and nothing else. With no strength at all it would be off.
  param.rc.i_aq_mode = X264_AQ_VARIANCE;
  param.rc.f_aq_strength = 0.0001;
  limit(most_kbits());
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
  all = true;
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
  coarse = calloc((size_t)across * down, sizeof *coarse);
  open_encoder();
  fresh = true;
  if (pointer) XFree(pointer);
  pointer = NULL;
  pointing = false;
  drawn.width = 0;
}

static int least(int a, int b) { return a < b ? a : b; }
static int most(int a, int b) { return a > b ? a : b; }

static void leave_all(void) {
  marked = 0;
  memset(unchanged, X264_MBINFO_CONSTANT, (size_t)across * down);
  for (int i = 0; i < across * down; i++) raised[i] = LEAVE;
}

static void mark(int top, int bottom, int left, int right) {
  int64_t at = now();
  for (int row = top; row < bottom; row++) {
    for (int i = row * across + left; i < row * across + right; i++) {
      marked += raised[i] > 0;
      unchanged[i] = 0;
      raised[i] = 0;
      coarse[i] = at;
    }
  }
}

// When the first of the coarse blocks has rested, or never.
static int64_t rested(void) {
  int64_t first = INT64_MAX;
  for (int i = 0; i < across * down; i++) {
    if (coarse[i] && coarse[i] < first) first = coarse[i];
  }
  return first < INT64_MAX ? first + RESTS_AFTER_MS : first;
}

// The next coarse blocks that rest.
static void mark_coarse(void) {
  leave_all();
  int64_t at = now();
  int room = most(sharp_blocks, kbits * 1000 / (BLOCK * BLOCK * BITS_PER_PIXEL));
  for (int i = 0; i < across * down && marked < room; i++) {
    if (!coarse[i] || coarse[i] + RESTS_AFTER_MS > at) continue;
    raised[i] = 0;
    coarse[i] = 0;
    marked++;
  }
}

// Where the pointer is on the screen, or nowhere.
static XRectangle spot(void) {
  XRectangle at = {0};
  if (!pointing) return at;
  int x = pointer->x - pointer->xhot, y = pointer->y - pointer->yhot;
  int left = most(0, x), top = most(0, y), right = least(width, x + pointer->width), bottom = least(height, y + pointer->height);
  if (left < right && top < bottom) at = (XRectangle){left, top, right - left, bottom - top};
  return at;
}

// Whether the pointer in the picture is another by now.
static bool look_at_pointer(void) {
  XFixesCursorImage *was = pointer, *is = XFixesGetCursorImage(display);
  if (!is) return false;
  pointer = is;
  bool moved = was && (is->x != was->x || is->y != was->y), other = was && is->cursor_serial != was->cursor_serial, before = pointing;
  pointing = now() - held >= HELD_MS && (pointing || moved);
  if (was) XFree(was);
  return pointing != before || (pointing && (moved || other));
}

static void draw_pointer(int top, int bottom) {
  XRectangle at = spot();
  for (int y = most(top, at.y); y < least(bottom, at.y + at.height); y++) {
    uint8_t *to = (uint8_t *)memory.shmaddr + (size_t)y * image->bytes_per_line + at.x * 4;
    unsigned long *from = pointer->pixels + (y - pointer->y + pointer->yhot) * pointer->width + at.x - pointer->x + pointer->xhot;
    for (int x = 0; x < at.width; x++, to += 4) {
      int through = 255 - (from[x] >> 24 & 255);
      for (int color = 0; color < 3; color++) to[color] = (from[x] >> color * 8 & 255) + to[color] * through / 255;
    }
  }
}

// Marks the blocks that a part of the screen reaches into, and widens the rows to read.
static void mark_part(XRectangle part, int *first, int *last) {
  int left = part.x / BLOCK, right = least(across, (part.x + part.width + BLOCK - 1) / BLOCK);
  int top = part.y / BLOCK, bottom = least(down, (part.y + part.height + BLOCK - 1) / BLOCK);
  if (!part.width || left >= right || top >= bottom) return;
  mark(top, bottom, left, right);
  *first = least(*first, top);
  *last = most(*last, bottom);
}

// Reads what changed into the picture, by whole rows of blocks. False when the screen has another size by now.
static bool read_changes(void) {
  leave_all();
  if (all) mark(0, down, 0, across);
  int first = all ? 0 : down, last = all ? down : 0, n = 0;
  XDamageSubtract(display, damage, None, region);
  XRectangle *parts = XFixesFetchRegion(display, region, &n);
  for (int i = 0; i < n; i++) mark_part(parts[i], &first, &last);
  if (parts) XFree(parts);
  mark_part(drawn, &first, &last);
  drawn = spot();
  mark_part(drawn, &first, &last);
  if (!marked) return true;

  int y = first * BLOCK, stride = image->bytes_per_line;
  image->height = least(height, last * BLOCK) - y;
  image->data = memory.shmaddr + (size_t)y * stride;
  if (!XShmGetImage(display, root, image, 0, y, AllPlanes)) return false;
  all = false;
  draw_pointer(y, y + image->height);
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

// Writes the picture, and returns its bits.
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
  return bytes * 8;
}

static void show_changes(void) {
  bool first = fresh;
  limit(most_kbits());
  if (show(false) < kbits * 1000 / 4) return;
  sharp_blocks = 0;
  if (!first && marked > across * down / 8) busy = now();
}

static void show_sharp(void) {
  mark_coarse();
  limit(NO_KBITS_LIMIT);
  int bits = show(true);
  sharp_blocks = least(marked * SHARP_GROWTH, kbits * 1000LL * marked / bits);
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
  bool moved = true, was_sharp = false;
  int64_t shown = 0, looked = 0, sized = 0, changed = 0;
  for (;;) {
    int64_t at = now();
    while (XPending(display)) {
      XEvent event;
      XNextEvent(display, &event);
      if (event.type != ConfigureNotify && event.type != damage_event + XDamageNotify) continue;
      if (event.type == ConfigureNotify && !resized) {
        resized = true;
        sized = at;
      }
      moved = true;
      changed = at;
      // It tells of the next change only once it was asked what changed.
      if (resized) XDamageSubtract(display, damage, None, None);
    }
    if (encoder && at >= looked + POINTER_EVERY_MS) {
      looked = at;
      if (look_at_pointer()) moved = true;
    }
    int64_t moving = moved ? shown + 1000 / FRAMES_PER_SECOND : INT64_MAX, resting = rested();
    // In another size all is drawn again, in steps. Until that is done, the device keeps the last picture.
    if (resized) moving = changed + SETTLES_MS < sized + SETTLES_BY_MS ? changed + SETTLES_MS : sized + SETTLES_BY_MS;
    if (allowed > 0 && resting <= at && (moving > at || !was_sharp)) {
      show_sharp();
      was_sharp = true;
      allowed--;
      continue;
    }
    if (allowed > 0 && moving <= at) {
      if (resized) fit_screen();
      resized = !read_changes();
      if (resized) continue;
      moved = false;
      if (!marked) continue;
      shown = at;
      show_changes();
      was_sharp = false;
      allowed--;
      continue;
    }
    int64_t due = moving < resting ? moving : resting;
    struct pollfd on[2] = {{STDIN_FILENO, POLLIN, 0}, {ConnectionNumber(display), POLLIN, 0}};
    int64_t next = encoder && looked + POINTER_EVERY_MS < due ? looked + POINTER_EVERY_MS : due;
    if (poll(on, 2, allowed > 0 && next < INT64_MAX ? (int)most(0, next - at) : -1) < 0 && errno != EINTR) fail("poll");
    if (on[1].revents & (POLLHUP | POLLERR)) return 0;
    if (!on[0].revents) continue;
    uint32_t words[256];
    ssize_t got = read(STDIN_FILENO, words, sizeof words);
    if (got <= 0) return 0;
    for (ssize_t i = 0; i < got / 4; i++) {
      if (words[i] == 0) allowed++;
      if (words[i] == 1) held = now();
      if (words[i] > 1) kbits = words[i];
    }
  }
}
