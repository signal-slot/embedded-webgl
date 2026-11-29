# Samples V3D's gpu_stats as fast as it can and prints, for each job of the
# render queue that ended: when it was seen (ms), how many ended since the
# last sample, and how long the queue ran since the job before ended (ms).
# The runtime of the queue grows while a job runs, so the difference is taken
# between the ends of jobs, not between samples.
import sys, time
path = '/sys/devices/platform/v3dbus/fec00000.v3d/gpu_stats'
end = time.monotonic() + float(sys.argv[1])
jobs = None
done = None  # runtime when the last job was seen to end
out = []
f = open(path)
while time.monotonic() < end:
    f.seek(0)
    for line in f.read().split('\n'):
        p = line.split()
        if p and p[0] == 'render':
            n, run = int(p[2]), int(p[3])
            if jobs is not None and n != jobs:
                if done is not None:
                    out.append((time.monotonic() * 1e3, n - jobs, (run - done) / 1e6))
                done = run
            jobs = n
for t, n, ms in out:
    print('job %.2f %d %.2f' % (t, n, ms))
