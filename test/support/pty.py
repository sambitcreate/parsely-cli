"""Runs a command in a pseudo terminal, with this process's stdin as its keyboard: pty.py ROWS COLUMNS COMMAND..."""
import fcntl, os, pty, select, struct, sys, termios

rows, columns, *command = sys.argv[1:]
# Not pty.spawn: with the Python of macOS it never returns.
pid, terminal = pty.fork()
if pid == 0:
    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", int(rows), int(columns), 0, 0))
    os.execvp(command[0], command)

inputs = [terminal, 0]
while True:
    ready = select.select(inputs, [], [])[0]
    if 0 in ready:
        keys = os.read(0, 1024)
        if keys:
            os.write(terminal, keys)
        else:
            inputs.remove(0)
    if terminal in ready:
        try:
            output = os.read(terminal, 65536)
        except OSError:  # Linux reports the end this way.
            break
        if not output:
            break
        os.write(1, output)
status = os.waitpid(pid, 0)[1]
sys.exit(128 + os.WTERMSIG(status) if os.WIFSIGNALED(status) else os.WEXITSTATUS(status))
