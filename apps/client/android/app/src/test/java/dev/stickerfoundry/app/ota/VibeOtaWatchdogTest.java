package dev.stickerfoundry.app.ota;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class VibeOtaWatchdogTest {
    private static final class FakeClock implements VibeOtaWatchdog.Clock {
        private long nowMs;

        FakeClock(long initialMs) {
            this.nowMs = initialMs;
        }

        @Override
        public long elapsedRealtimeMs() {
            return nowMs;
        }

        void advanceBy(long deltaMs) {
            nowMs += deltaMs;
        }
    }

    private static final class ScheduledCall {
        final Runnable task;
        final long delayMs;
        final long fireAtMs;
        boolean cancelled;
        boolean executed;

        ScheduledCall(Runnable task, long delayMs, long fireAtMs) {
            this.task = task;
            this.delayMs = delayMs;
            this.fireAtMs = fireAtMs;
        }
    }

    private static final class FakeScheduler implements VibeOtaWatchdog.Scheduler {
        private final FakeClock clock;
        final List<ScheduledCall> calls = new ArrayList<>();

        FakeScheduler(FakeClock clock) {
            this.clock = clock;
        }

        @Override
        public void schedule(Runnable task, long delayMs) {
            calls.add(new ScheduledCall(task, delayMs, clock.elapsedRealtimeMs() + delayMs));
        }

        @Override
        public void cancel(Runnable task) {
            for (ScheduledCall call : calls) {
                if (call.task == task) {
                    call.cancelled = true;
                }
            }
        }

        ScheduledCall lastCall() {
            return calls.get(calls.size() - 1);
        }

        void advanceAndRunDue(long deltaMs) {
            clock.advanceBy(deltaMs);
            runDue();
        }

        void runDue() {
            int limit = calls.size();
            for (int i = 0; i < limit; i++) {
                ScheduledCall call = calls.get(i);
                if (!call.cancelled && !call.executed && call.fireAtMs <= clock.elapsedRealtimeMs()) {
                    call.executed = true;
                    call.task.run();
                }
            }
        }
    }

    @Test
    public void coldLaunchArmSchedulesExactTimeoutAndDoesNotFireEarly() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        watchdog.arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);

        assertTrue(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(10_000L, watchdog.remainingMs());
        assertEquals(1, scheduler.calls.size());
        assertEquals(10_000L, scheduler.lastCall().delayMs);

        watchdog.resume();
        assertEquals(1, scheduler.calls.size());

        scheduler.advanceAndRunDue(9_999L);
        assertEquals(0, timeouts.get());
        assertTrue(watchdog.isArmed());
        assertEquals(1L, watchdog.remainingMs());

        scheduler.advanceAndRunDue(1L);
        assertEquals(1, timeouts.get());
        assertFalse(watchdog.isArmed());
        assertEquals(0L, watchdog.remainingMs());
    }

    @Test
    public void disarmBeforeTimeoutCancelsHandleAndPreventsRollback() {
        FakeClock clock = new FakeClock(5_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        watchdog.arm(10_000L);
        scheduler.advanceAndRunDue(2_500L);
        assertEquals(0, timeouts.get());

        watchdog.disarm();
        assertFalse(watchdog.isArmed());
        assertTrue(scheduler.lastCall().cancelled);

        scheduler.advanceAndRunDue(20_000L);
        watchdog.resume();
        scheduler.advanceAndRunDue(20_000L);
        assertEquals(0, timeouts.get());
        assertEquals(1, scheduler.calls.size());
    }

    @Test
    public void timeoutSupportsRecursiveFallbackRearmWithFullDelay() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        final VibeOtaWatchdog[] holder = new VibeOtaWatchdog[1];
        holder[0] = new VibeOtaWatchdog(clock, scheduler, () -> {
            int count = timeouts.incrementAndGet();
            if (count == 1) {
                holder[0].arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);
            }
        });
        VibeOtaWatchdog watchdog = holder[0];

        watchdog.arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);
        scheduler.advanceAndRunDue(10_000L);
        assertEquals(1, timeouts.get());
        assertTrue(watchdog.isArmed());
        assertEquals(10_000L, scheduler.calls.get(1).delayMs);

        scheduler.advanceAndRunDue(9_999L);
        assertEquals(1, timeouts.get());
        scheduler.advanceAndRunDue(1L);
        assertEquals(2, timeouts.get());
        assertFalse(watchdog.isArmed());
    }

    @Test
    public void pauseAfter3500MsAndResumeSchedulesExactRemaining6500Ms() {
        FakeClock clock = new FakeClock(10_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        watchdog.arm(10_000L);
        scheduler.advanceAndRunDue(3_500L);
        watchdog.pause();
        assertTrue(scheduler.calls.get(0).cancelled);
        assertTrue(watchdog.isPaused());
        assertEquals(6_500L, watchdog.remainingMs());

        scheduler.advanceAndRunDue(60_000L);
        assertEquals(0, timeouts.get());
        assertEquals(6_500L, watchdog.remainingMs());

        watchdog.resume();
        assertTrue(watchdog.isArmed());
        assertEquals(6_500L, scheduler.calls.get(1).delayMs);

        scheduler.advanceAndRunDue(6_499L);
        assertEquals(0, timeouts.get());
        scheduler.advanceAndRunDue(1L);
        assertEquals(1, timeouts.get());
    }

    @Test
    public void staleQueuedCallbacksAreIgnoredAndNonPositiveTimeoutClamps() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        watchdog.arm(10_000L);
        Runnable firstTask = scheduler.lastCall().task;
        watchdog.disarm();
        firstTask.run();
        assertEquals(0, timeouts.get());

        watchdog.arm(0L);
        assertEquals(1L, scheduler.lastCall().delayMs);
    }
}
