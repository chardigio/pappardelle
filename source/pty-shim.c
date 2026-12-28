struct winsize { unsigned short row, col, xpixel, ypixel; };
int openpty(int *, int *, char *, void *, struct winsize *);
int ioctl(int, unsigned long, ...);
int fork(void);
int setsid(void);
int dup2(int, int);
int close(int);
int execvp(const char *, char *const[]);
#if defined(__APPLE__)
/* A macOS shared library cannot link environ itself; only executables can. */
char ***_NSGetEnviron(void);
#define environ (*_NSGetEnviron())
#else
extern char **environ;
#endif
void _exit(int);
int waitpid(int, int *, int);
void *signal(int, void *);
int sigprocmask(int, const void *, void *);
int tcflush(int, int);
int tcflow(int, int);
int open(const char *, int, ...);
long write(int, const void *, unsigned long);
#if defined(__APPLE__)
#define GET_SIZE 0x40087468UL
#define SET_SIZE 0x80087467UL
#define TAKE_TTY 0x20007461UL
#define SET_MASK 3
#define UNREAD_INPUT 1
#define STOP_OUTPUT 1
#define START_OUTPUT 2
/* O_WRONLY | O_NOCTTY | O_NONBLOCK */
#define WRITE_NOW 0x20005
#else
#define GET_SIZE 0x5413UL
#define SET_SIZE 0x5414UL
#define TAKE_TTY 0x540EUL
#define SET_MASK 2
#define UNREAD_INPUT 0
#define STOP_OUTPUT 0
#define START_OUTPUT 1
#define WRITE_NOW 0x901
#endif
int pty_open(int *master, int *slave, char *name, unsigned short *size) {
	struct winsize w = {size[0], size[1], size[2], size[3]};
	return openpty(master, slave, name, 0, &w);
}
int pty_get_size(int fd, unsigned short *size) {
	struct winsize w;
	int rc = ioctl(fd, GET_SIZE, &w);
	size[0] = w.row; size[1] = w.col; size[2] = w.xpixel; size[3] = w.ypixel;
	return rc;
}
int pty_set_size(int fd, unsigned short *size) {
	struct winsize w = {size[0], size[1], size[2], size[3]};
	return ioctl(fd, SET_SIZE, &w);
}
int pty_drop_input(int slave) {
	return tcflush(slave, UNREAD_INPUT);
}
/* Linux only starts what tcflow stopped, so a Ctrl-S needs the stop first. */
int pty_start_output(int slave) {
	tcflow(slave, STOP_OUTPUT);
	return tcflow(slave, START_OUTPUT);
}
/* Writes to the program's side what it has room for, and returns how much that
   was. O_NONBLOCK needs an open of its own: set on the slave, the program's
   own reads and writes would get it. */
int pty_write_now(const char *name, const char *bytes, int length) {
	long written;
	int fd = open(name, WRITE_NOW);
	if (fd < 0) return 0;
	written = write(fd, bytes, length);
	close(fd);
	return written < 0 ? 0 : (int)written;
}
/* Between fork and exec the child makes only async-signal-safe calls. */
int pty_spawn(int master, int slave, char *const argv[], char **envp) {
	int pid = fork();
	if (pid != 0) return pid;
	/* Bun ignores SIGPIPE, and an exec keeps what is ignored or blocked, so
	   'yes | head' would end in write errors. Big enough for any sigset_t. */
	unsigned char none[128] = {0};
	for (int sig = 1; sig < 32; sig++) signal(sig, 0);
	sigprocmask(SET_MASK, none, 0);
	setsid();
	ioctl(slave, TAKE_TTY, 0);
	dup2(slave, 0); dup2(slave, 1); dup2(slave, 2);
	if (slave > 2) close(slave);
	close(master);
	if (envp) environ = envp;
	execvp(argv[0], argv);
	_exit(127);
	return -1;
}
/* The exit status once the child has exited, or -1 while it runs. */
int pty_reap(int pid) {
	int status = 0;
	if (waitpid(pid, &status, 1) != pid) return -1;
	if ((status & 0x7f) == 0) return (status >> 8) & 0xff;
	return 128 + (status & 0x7f);
}
