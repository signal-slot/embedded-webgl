/* The clock of the application CPUs, on a TI K3 SoC (CONFIG_EWGL_CPU_CLOCK_HZ).
 *
 * On the Verdin AM62P, U-Boot's SPL sets the Cortex-A53 clock to 1250 MHz
 * ("Changed A53 CPU frequency to 1250000000Hz (U grade) in DT"), and a Zephyr
 * image keeps it.  Toradex's Linux on the same module runs the cores at
 * 1400 MHz, the top of its table of frequencies (cpufreq-dt, with the speed
 * grade's entries).  This asks the device manager for the frequency Linux
 * uses.
 *
 * The cores share one clock (Linux: opp-shared), set through the first
 * core's TISCI device.  The result is read back from every core and printed:
 * the device manager may refuse, or give another frequency. */

#include <zephyr/device.h>
#include <zephyr/devicetree.h>
#include <zephyr/init.h>
#include <zephyr/kernel.h>
#include <zephyr/sys/printk.h>

#if CONFIG_EWGL_CPU_CLOCK_HZ > 0

#include <zephyr/drivers/firmware/tisci/tisci.h>

BUILD_ASSERT(DT_NODE_EXISTS(DT_NODELABEL(dmsc)), "CONFIG_EWGL_CPU_CLOCK_HZ needs the TISCI node dmsc");

#define CPU_CLOCK_ID 0 /* the cores' functional clock */

static int cpu_clock_init(void)
{
	const struct device *sci = DEVICE_DT_GET(DT_NODELABEL(dmsc));
	const uint32_t first = CONFIG_EWGL_CPU_CLOCK_TISCI_DEVICE;
	const uint64_t hz = (uint64_t)CONFIG_EWGL_CPU_CLOCK_HZ;
	uint64_t before = 0;

	if (!device_is_ready(sci)) {
		printk("cpu-clock: TISCI is not ready; the clock stays as it is\n");
		return 0;
	}
	(void)tisci_cmd_clk_get_freq(sci, first, CPU_CLOCK_ID, &before);
	const int rc = tisci_cmd_clk_set_freq(sci, first, CPU_CLOCK_ID, hz, hz, hz);

	printk("cpu-clock: asked for %llu MHz (was %llu MHz): %s\n", hz / 1000000u, before / 1000000u,
	       rc == 0 ? "done" : "refused");
	for (unsigned int cpu = 0; cpu < arch_num_cpus(); ++cpu) {
		uint64_t now = 0;

		if (tisci_cmd_clk_get_freq(sci, first + cpu, CPU_CLOCK_ID, &now) == 0) {
			printk("cpu-clock: CPU %u at %llu MHz\n", cpu, now / 1000000u);
		}
	}
	return 0;
}

/* After TISCI (CONFIG_TISCI_INIT_PRIORITY, POST_KERNEL), before main(). */
SYS_INIT(cpu_clock_init, APPLICATION, 0);

#endif
