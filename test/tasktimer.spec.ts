import { describe, expect, it, vi } from 'vitest';

import {
  ErrorCode,
  Event,
  type ITaskOptions,
  type ITaskTimerEvent,
  State,
  Task,
  TaskTimer,
  TaskTimerError
} from '../src/index.js';

/**
 *  Blocks the event loop synchronously for the given duration.
 */
function block(ms = 100): void {
  const start = Date.now();
  while (Date.now() - start < ms) {
    // busy-wait
  }
}

/**
 *  Resolves (or rejects with an `Error` value) after a short delay.
 */
function getPromise(value: unknown, delay = 50): Promise<unknown> {
  return new Promise((resolve, reject) => {
    setTimeout(() => (value instanceof Error ? reject(value) : resolve(value)), delay);
  });
}

const noop = (): void => undefined;

describe('TaskTimer exports & defaults', () => {
  it('exposes State, Event and Task as named exports', () => {
    expect(State).toEqual(expect.any(Object));
    expect(Event).toEqual(expect.any(Object));
    expect(typeof Task).toBe('function'); // the Task class
  });

  it('applies timer defaults and option overrides', () => {
    let timer = new TaskTimer();
    expect(timer.interval).toBe(1000);
    expect(timer.precision).toBe(true);
    expect(timer.stopOnCompleted).toBe(false);
    expect(timer.silentErrors).toBe(true);
    expect(timer.time).toEqual({ started: 0, stopped: 0, elapsed: 0 });

    timer = new TaskTimer({
      interval: 2500,
      precision: false,
      stopOnCompleted: true,
      silentErrors: false
    });
    expect(timer.interval).toBe(2500);
    expect(timer.precision).toBe(false);
    expect(timer.stopOnCompleted).toBe(true);
    expect(timer.silentErrors).toBe(false);

    // interval below the minimum is clamped
    expect(new TaskTimer(5).interval).toBe(20);
  });

  it('applies task defaults and option overrides', () => {
    const timer = new TaskTimer();
    // id is required when constructing a Task directly
    expect(() => new Task({ callback: noop })).toThrow();
    // id is optional when adding via TaskTimer#add()
    expect(() => timer.add({ callback: noop })).not.toThrow();

    let task = new Task({ id: 'my-task', callback: noop });
    expect(task.enabled).toBe(true);
    expect(task.id).toBe('my-task');
    expect(task.tickDelay).toBe(0);
    expect(task.tickInterval).toBe(1);
    expect(task.totalRuns).toBe(null);
    expect(task.removeOnCompleted).toBe(false);
    expect(task.defer).toBe(false);
    expect(task.lead).toBe(false);
    expect(task.data).toBeUndefined();
    expect(task.currentRuns).toBe(0);
    expect(task.time).toEqual({ started: 0, stopped: 0, elapsed: 0 });
    expect(task.completed).toBe(false);

    task = timer.add({ callback: noop }).get('task1')!;
    expect(task.id).toBe('task1');

    const callback = (): void => undefined;
    task = new Task({
      id: 'my-task-2',
      enabled: false,
      tickDelay: 10,
      tickInterval: 5,
      totalRuns: 3,
      removeOnCompleted: true,
      defer: true,
      lead: true,
      data: { tag: 'x' },
      callback
    });
    expect(task.enabled).toBe(false);
    expect(task.tickDelay).toBe(10);
    expect(task.tickInterval).toBe(5);
    expect(task.totalRuns).toBe(3);
    expect(task.removeOnCompleted).toBe(true);
    expect(task.defer).toBe(true);
    expect(task.lead).toBe(true);
    expect(task.data).toEqual({ tag: 'x' });
    expect(task.callback).toBe(callback);
  });

  it('carries typed user data on a task (get/set/serialize)', () => {
    const timer = new TaskTimer();
    timer.add({ id: 'd', data: { user: 42 }, callback: noop });
    const task = timer.get<{ user: number }>('d')!;
    expect(task.data.user).toBe(42);
    task.data = { user: 7 };
    expect(task.data.user).toBe(7);
    // user data is serialized with the task
    expect(JSON.parse(JSON.stringify(task)).data).toEqual({ user: 7 });
  });

  it('runs a lead task immediately on start, before the first interval', () => {
    const timer = new TaskTimer(10_000); // huge interval; a non-lead task would wait 10s
    let runs = 0;
    timer.add({
      id: 'lead',
      lead: true,
      callback: (): void => {
        runs++;
      }
    });
    timer.start();
    expect(runs).toBe(1); // ran synchronously on the leading edge
    timer.stop();
  });

  it('does not lead-run a task while its startDate is still in the future', () => {
    const timer = new TaskTimer(10_000);
    let runs = 0;
    timer.add({
      id: 'lead',
      lead: true,
      startDate: new Date(Date.now() + 60_000),
      callback: (): void => {
        runs++;
      }
    });
    timer.start();
    expect(runs).toBe(0);
    timer.stop();
  });

  it('a lead task runs exactly once more than an identical non-lead task', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(20);
      let leadRuns = 0;
      let plainRuns = 0;
      timer.add({
        id: 'lead',
        lead: true,
        callback: (): void => {
          leadRuns++;
        }
      });
      timer.add({
        id: 'plain',
        callback: (): void => {
          plainRuns++;
        }
      });
      // TICK fires before this tick's tasks run, so at tickCount === 3 both have
      // run on ticks 1 and 2; the lead task also ran once at start.
      timer.on(Event.TICK, () => {
        if (timer.tickCount === 3) {
          try {
            expect(plainRuns).toBe(2);
            expect(leadRuns).toBe(3);
            expect(leadRuns).toBe(plainRuns + 1); // the extra leading-edge run
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));

  it('validates Task construction', () => {
    expect(() => new Task(null as any)).toThrow('A unique task ID is required.');
    expect(() => new Task({ callback: noop } as any)).toThrow('A unique task ID is required.');
    expect(() => new Task({ id: 'x' } as any)).toThrow(
      'A callback function is required for a task to run.'
    );
    const date = Date.now();
    expect(
      () =>
        new Task({
          id: 'x',
          startDate: new Date(date + 100),
          stopDate: new Date(date),
          callback: noop
        })
    ).toThrow('Task start date cannot be the same or after stop date.');
  });

  it('reset() guards the id and re-applies options', () => {
    const task = new Task({ id: 'r', totalRuns: 3, callback: noop });
    expect(() => task.reset({ id: 'other' } as any)).toThrow('Cannot change ID of a task.');
    // same id is allowed and re-applies options
    expect(() => task.reset({ id: 'r', totalRuns: 5, callback: noop } as any)).not.toThrow();
    expect(task.totalRuns).toBe(5);
    // no options just resets the run count, keeping the configuration
    task.reset();
    expect(task.totalRuns).toBe(5);
    expect(task.currentRuns).toBe(0);
  });

  it('generates unique task IDs, skipping collisions', () => {
    const timer = new TaskTimer();
    timer.add({ id: 'task2', callback: noop }); // taskCount = 1 → next auto would be "task2"
    timer.add(noop); // collides with "task2" → "task3"
    expect(timer.get('task3')).toBeDefined();
    expect(timer.taskCount).toBe(2);
  });

  it('exposes all tasks (and their ids) via the tasks getter', () => {
    const timer = new TaskTimer();
    expect(timer.tasks).toEqual([]);
    timer.add({ id: 'a', callback: noop });
    timer.add({ id: 'b', callback: noop });
    const tasks = timer.tasks;
    expect(tasks).toHaveLength(2);
    expect(tasks.every((t) => t instanceof Task)).toBe(true);
    expect(tasks.map((t) => t.id)).toEqual(['a', 'b']); // insertion order
    timer.remove('a');
    expect(timer.tasks.map((t) => t.id)).toEqual(['b']);
  });

  it('get() returns undefined for an unknown id', () => {
    const timer = new TaskTimer();
    expect(timer.get('nope')).toBeUndefined();
  });

  it('preserves an explicit id and only auto-generates when missing', () => {
    const timer = new TaskTimer();
    timer.add({ id: 'explicit', tickInterval: 4, callback: noop });
    expect(timer.get('explicit')).toBeDefined();
    expect(timer.get('explicit')!.tickInterval).toBe(4);
    // a Task instance keeps its own id (no overwrite/auto-generation)
    const instance = new Task({ id: 'inst', callback: noop });
    timer.add(instance);
    expect(timer.get('inst')).toBe(instance);
  });

  it('reset() preserves the timer configuration', () => {
    const timer = new TaskTimer({ interval: 2500, precision: false, stopOnCompleted: true });
    timer.reset();
    expect(timer.interval).toBe(2500);
    expect(timer.precision).toBe(false);
    expect(timer.stopOnCompleted).toBe(true);
  });

  it('totalRuns is honestly number | null (null when unset or non-finite)', () => {
    expect(new Task({ id: 'a', callback: noop }).totalRuns).toBe(null);
    expect(new Task({ id: 'b', totalRuns: Number.NaN, callback: noop }).totalRuns).toBe(null);
    expect(new Task({ id: 'c', totalRuns: 3, callback: noop }).totalRuns).toBe(3);
  });
});

describe('TaskTimerError', () => {
  it('is an Error, carries a code, and preserves the cause', () => {
    const cause = new Error('boom');
    const err = new TaskTimerError('nope', { code: ErrorCode.NO_SUCH_TASK, cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(TaskTimerError);
    expect(err.name).toBe('TaskTimerError');
    expect(err.message).toBe('nope');
    expect(err.code).toBe(ErrorCode.NO_SUCH_TASK);
    expect(err.cause).toBe(cause);
  });

  it('throws a coded TaskTimerError from each failure path', () => {
    const grab = (fn: () => unknown): TaskTimerError => {
      try {
        fn();
      } catch (e) {
        return e as TaskTimerError;
      }
      throw new Error('expected the call to throw');
    };
    const timer = new TaskTimer();
    timer.add({ id: 'dup', callback: noop });
    const date = Date.now();

    const cases: Array<[() => unknown, ErrorCode]> = [
      [() => timer.add(null as any), ErrorCode.NO_TASK_PROVIDED],
      [() => timer.add({ id: 'dup', callback: noop }), ErrorCode.DUPLICATE_TASK_ID],
      [() => timer.remove('ghost'), ErrorCode.NO_SUCH_TASK],
      [() => new Task({ callback: noop } as any), ErrorCode.TASK_ID_REQUIRED],
      [() => new Task({ id: 'x' } as any), ErrorCode.CALLBACK_REQUIRED],
      [
        () =>
          new Task({
            id: 'x',
            startDate: new Date(date + 100),
            stopDate: new Date(date),
            callback: noop
          }),
        ErrorCode.INVALID_DATE_RANGE
      ],
      [
        () => new Task({ id: 'r', callback: noop }).reset({ id: 'other' } as any),
        ErrorCode.CANNOT_CHANGE_ID
      ]
    ];

    for (const [fn, code] of cases) {
      const err = grab(fn);
      expect(err).toBeInstanceOf(TaskTimerError);
      expect(err.code).toBe(code);
    }
  });
});

describe('TaskTimer state machine', () => {
  it('transitions through start/pause/resume/stop/reset', () => {
    const timer = new TaskTimer(50);
    expect(timer.state).toBe(State.IDLE);
    // pause/stop are no-ops while not running
    expect(timer.pause().state).toBe(State.IDLE);
    expect(timer.stop().state).toBe(State.IDLE);
    // resume while idle starts the timer
    timer.resume();
    expect(timer.state).toBe(State.RUNNING);
    timer.pause();
    expect(timer.state).toBe(State.PAUSED);
    // resume is a no-op unless paused/idle; here it resumes
    timer.resume();
    expect(timer.state).toBe(State.RUNNING);
    // resume while already running is a no-op (does not re-run)
    const runs = timer.runCount;
    timer.resume();
    expect(timer.state).toBe(State.RUNNING);
    expect(timer.runCount).toBe(runs);
    timer.stop();
    expect(timer.state).toBe(State.STOPPED);
    expect(timer.time.stopped).not.toBe(0);
    // a stopped timer's elapsed is frozen at (stopped - started) and small here
    const elapsed = timer.time.elapsed;
    expect(elapsed).toBe(timer.time.stopped - timer.time.started);
    expect(elapsed).toBeGreaterThanOrEqual(0);
    expect(elapsed).toBeLessThan(1000);
    block(15);
    expect(timer.time.elapsed).toBe(elapsed); // does not keep counting after stop
    timer.reset();
    expect(timer.state).toBe(State.IDLE);
  });
});

describe('TaskTimer task management', () => {
  it('adds, runs and removes tasks', () =>
    new Promise<void>((resolve, reject) => {
      const interval = 40;
      const timer = new TaskTimer(interval);
      expect(timer.taskCount).toBe(0);

      const task1: ITaskOptions = {
        id: 'heartbeat',
        tickInterval: 2,
        totalRuns: 2,
        callback(task: Task): void {
          try {
            expect(task.id).toBe('heartbeat');
            expect(timer.tickCount % 2).toBe(0);
            expect(task.currentRuns).toBeLessThanOrEqual(task.totalRuns!);
            expect(timer.time.stopped).toBe(0);
          } catch (err) {
            reject(err);
          }
        }
      };
      timer.add(task1);
      expect(timer.taskCount).toBe(1);

      // a Task instance with removeOnCompleted
      const task2 = new Task({
        id: 'remove-check',
        tickInterval: 5,
        totalRuns: 1,
        removeOnCompleted: true,
        callback(): void {
          try {
            expect(timer.tickCount).toBe(5);
            expect(timer.get('remove-check')).toBeDefined();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.add(task2);
      expect(timer.taskCount).toBe(2);

      const task3: ITaskOptions = {
        id: 'final-check',
        tickInterval: 7,
        totalRuns: 1,
        callback(): void {
          try {
            expect(timer.tickCount).toBe(7);
            // remove-check removed itself on completion
            expect(timer.get('remove-check')).toBeUndefined();
            expect(timer.taskCount).toBe(2);
            timer.remove('heartbeat');
            expect(timer.taskCount).toBe(1);
            timer.stop();
            expect(timer.state).toBe(State.STOPPED);
            timer.reset();
            expect(timer.taskCount).toBe(0);
            expect(timer.state).toBe(State.IDLE);
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      };
      timer.add(task3);
      expect(timer.taskCount).toBe(3);

      // cannot add a duplicate id
      expect(() => timer.add({ id: 'heartbeat', callback: noop })).toThrow(
        "A task with id 'heartbeat' already exists."
      );
      // cannot add without a callback
      expect(() => timer.add({ id: 'no-callback' } as any)).toThrow(
        'A callback function is required for a task to run.'
      );
      expect(() => timer.add(null as any)).toThrow(
        'Either a task, task options or a callback is required.'
      );
      // cannot remove a non-existing task
      expect(() => timer.remove('non-existing')).toThrow("No tasks exist with ID: 'non-existing'.");

      timer.start();
    }));

  it('accepts an array of mixed task definitions', () => {
    const timer = new TaskTimer();
    const task = new Task({ id: 'instance', callback: noop });
    timer.add([task, { id: 'options', callback: noop }, noop]);
    expect(timer.taskCount).toBe(3);
    expect(timer.get('instance')).toBe(task);
  });
});

describe('TaskTimer events', () => {
  it('emits the full lifecycle of events', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(40);
      const seen: Event[] = [];
      const taskComp: ITaskOptions = { id: 'comp', totalRuns: 2, callback: noop };
      const autoTaskID = 'task2';

      timer
        .on(Event.STARTED, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          expect(e.timer).toBe(timer);
        })
        .on(Event.TICK, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          expect(e.task).toBeUndefined();
          if (timer.tickCount === 2) timer.add(taskComp);
          if (timer.tickCount === 3) timer.add(noop);
        })
        .on(Event.TASK_ADDED, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          expect(e.task instanceof Task).toBe(true);
        })
        .on(Event.TASK, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          expect(e.task instanceof Task).toBe(true);
        })
        .on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          expect(e.task!.id).toBe(taskComp.id);
          timer.remove(autoTaskID);
        })
        .on(Event.TASK_REMOVED, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          expect(e.task!.id).toBe(autoTaskID);
          timer.pause();
        })
        .on(Event.PAUSED, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          timer.resume();
        })
        .on(Event.RESUMED, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          timer.stop();
        })
        .on(Event.STOPPED, (e: ITaskTimerEvent) => {
          seen.push(e.name);
          timer.reset();
        })
        // a second STOPPED listener
        .on(Event.STOPPED, () => seen.push(Event.STOPPED))
        .on(Event.RESET, (e: ITaskTimerEvent) => {
          try {
            seen.push(e.name);
            expect(timer.runCount).toBe(2);
            for (const name of [
              Event.STARTED,
              Event.TICK,
              Event.TASK_ADDED,
              Event.TASK,
              Event.TASK_COMPLETED,
              Event.TASK_REMOVED,
              Event.PAUSED,
              Event.RESUMED,
              Event.RESET
            ]) {
              expect(seen).toContain(name);
            }
            expect(timer.listenerCount(Event.STOPPED)).toBe(2);
            resolve();
          } catch (err) {
            reject(err);
          }
        });

      timer.start();
      expect(timer.state).toBe(State.RUNNING);
    }));

  it('stops automatically when all tasks complete (stopOnCompleted)', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer({ interval: 40, stopOnCompleted: true });
      timer.add([
        { totalRuns: 2, callback: noop },
        { totalRuns: 4, callback: noop }
      ]);
      expect(timer.taskCount).toBe(2);
      timer.on(Event.STOPPED, () => {
        try {
          expect(timer.state).toBe(State.STOPPED);
          expect(timer.taskRunCount).toBe(6);
          expect(timer.runCount).toBe(1);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      // resume() acts as start() when idle
      timer.resume();
    }));
});

describe('Task scheduling by date', () => {
  it('ends a task whose stopDate has passed instead of running it once more', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 20, precision: false });
      const callback = vi.fn();
      const onCompleted = vi.fn();
      timer.on(Event.TASK_COMPLETED, onCompleted);
      timer.add({ id: 'deadline', stopDate: Date.now() + 30, callback });

      timer.start();
      vi.advanceTimersByTime(20); // tick 1 at 20 ms, before the deadline
      expect(callback).toHaveBeenCalledOnce();
      const task = timer.get('deadline')!;
      expect(task.completed).toBe(false);

      vi.advanceTimersByTime(20); // tick 2 at 40 ms, past the deadline
      expect(callback).toHaveBeenCalledOnce();
      expect(task.currentRuns).toBe(1);
      expect(task.completed).toBe(true);
      expect(onCompleted).toHaveBeenCalledOnce();
      expect(task.time.stopped).toBe(Date.now());
      expect(task.time.elapsed).toBe(task.time.stopped - task.time.started);

      vi.advanceTimersByTime(40); // completed once, not on every later tick
      expect(onCompleted).toHaveBeenCalledOnce();
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats the stopDate instant itself as past', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 20, precision: false });
      const callback = vi.fn();
      timer.add({ id: 'edge', stopDate: Date.now() + 40, callback });

      timer.start();
      vi.advanceTimersByTime(20);
      expect(callback).toHaveBeenCalledOnce();

      vi.advanceTimersByTime(20); // the tick lands exactly on the stopDate
      expect(callback).toHaveBeenCalledOnce();
      expect(timer.get('edge')!.completed).toBe(true);
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes a disabled task by its stopDate', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 20, precision: false, stopOnCompleted: true });
      const callback = vi.fn();
      const onCompleted = vi.fn();
      timer.on(Event.TASK_COMPLETED, onCompleted);
      timer.add({ id: 'held', enabled: false, stopDate: Date.now() + 30, callback });

      timer.start();
      vi.advanceTimersByTime(20);
      expect(onCompleted).not.toHaveBeenCalled();

      vi.advanceTimersByTime(20);
      expect(callback).not.toHaveBeenCalled();
      expect(onCompleted).toHaveBeenCalledOnce();
      const task = timer.get('held')!;
      expect(task.completed).toBe(true);
      expect(task.time).toEqual({ started: 0, stopped: 0, elapsed: 0 });
      expect(timer.state).toBe(State.STOPPED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not lead-run a task whose stopDate has passed', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 20, precision: false });
      const callback = vi.fn();
      const onCompleted = vi.fn();
      timer.on(Event.TASK_COMPLETED, onCompleted);
      timer.add({ id: 'late', lead: true, stopDate: Date.now() - 1, callback });

      timer.start();
      expect(callback).not.toHaveBeenCalled();
      expect(onCompleted).toHaveBeenCalledOnce();
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a startDate equal to or after stopDate', () => {
    const timer = new TaskTimer(40);
    const date = Date.now();
    expect(() =>
      timer.add({ id: 'd', startDate: new Date(date), stopDate: new Date(date), callback: noop })
    ).toThrow('Task start date cannot be the same or after stop date.');
  });

  it('honors startDate and stopDate', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer({ interval: 50, stopOnCompleted: true });
      const startDate = new Date(Date.now() + 200);
      const stopDate = new Date(Date.now() + 700);
      timer.add({
        id: 'task-date',
        startDate,
        stopDate,
        callback(task: Task): void {
          if (task.currentRuns === 1) {
            try {
              expect(Date.now() - startDate.getTime()).toBeLessThan(200);
            } catch (err) {
              reject(err);
            }
          }
        }
      });

      const task = timer.get('task-date')!;
      expect(task.completed).toBe(false);
      expect(task.time).toEqual({ started: 0, stopped: 0, elapsed: 0 });

      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
        const t = e.task!;
        try {
          expect(t.completed).toBe(true);
          expect(t.currentRuns).toBeGreaterThanOrEqual(1);
          expect(t.time.elapsed).toBe(t.time.stopped - t.time.started);
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));
});

describe('Task reset & serialization', () => {
  it('resets run count and re-configures', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(40);
      const task = new Task({ id: 'r', tickInterval: 1, totalRuns: 3, callback: noop });
      timer.add(task);

      timer.on(Event.TICK, () => {
        try {
          if (timer.tickCount === 3) {
            expect(task.currentRuns).toBe(2);
            expect(() => task.reset({ id: 'nope' } as any)).toThrow('Cannot change ID of a task.');
            task.reset();
          } else if (timer.tickCount === 5) {
            task.reset({ totalRuns: 2, callback: noop });
          }
        } catch (err) {
          reject(err);
        }
      });
      timer.on(Event.TASK_COMPLETED, () => {
        try {
          expect(task.totalRuns).toBe(2);
          expect(task.currentRuns).toBe(2);
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));

  it('serializes to JSON without the callback', () => {
    const task = new Task({ id: 'json', tickInterval: 1, totalRuns: 3, callback: noop });
    const o = JSON.parse(JSON.stringify(task));
    expect(o.id).toBe('json');
    expect(o.tickInterval).toBe(1);
    expect(o.totalRuns).toBe(3);
    expect(o.currentRuns).toBe(0);
    expect(o.startDate).toBe(null);
    expect(o.stopDate).toBe(null);
    expect(o.callback).toBeUndefined();
  });
});

describe('Task callbacks', () => {
  it('supports sync, deferred, done() and Promise tasks; skips disabled', () =>
    new Promise<void>((resolve, reject) => {
      // interval comfortably larger than the async delays, so a one-shot task's
      // async work resolves (marking it completed) before its next tick.
      const timer = new TaskTimer(80);
      timer.add(new Task({ id: 'sync', totalRuns: 1, callback: noop }));
      timer.add(
        new Task({
          id: 'async-done',
          tickDelay: 2,
          totalRuns: 1,
          callback(_task: Task, done?: () => void): void {
            setTimeout(() => done?.(), 20);
          }
        })
      );
      timer.add(new Task({ id: 'defer', tickDelay: 2, totalRuns: 1, defer: true, callback: noop }));
      timer.add(
        new Task({
          id: 'promise',
          tickDelay: 3,
          totalRuns: 1,
          callback: (): Promise<unknown> => getPromise(true, 20)
        })
      );
      timer.add(
        new Task({ id: 'disabled', enabled: false, tickDelay: 2, totalRuns: 1, callback: noop })
      );

      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
        const task = e.task!;
        if (task.id === 'promise') {
          try {
            // each enabled task (sync, async-done, deferred, promise) ran; the
            // disabled one was skipped. Asserting per-task currentRuns is robust
            // to timing: under load, precision catch-up can re-run a one-shot
            // async task before its promise settles, which would inflate a total.
            expect(timer.get('disabled')!.currentRuns).toBe(0);
            for (const id of ['sync', 'async-done', 'defer', 'promise']) {
              expect(timer.get(id)!.currentRuns).toBeGreaterThanOrEqual(1);
            }
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));

  it('completes a sync task via the synchronous #done path (no spurious error)', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(15);
      const guard = setTimeout(() => {
        timer.stop();
        reject(new Error('sync task never completed'));
      }, 300);
      let errored = false;
      // a sync callback returns a non-thenable; it must go through the plain
      // sync branch, not be treated as a Promise (which would throw + emit taskError).
      timer.on(Event.TASK_ERROR, () => {
        errored = true;
      });
      timer.add({ id: 's', totalRuns: 1, callback: noop });
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
        if (e.task!.id === 's') {
          clearTimeout(guard);
          try {
            expect(e.task!.completed).toBe(true);
            expect(errored).toBe(false);
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));

  it('completes a task only once its done() callback is called', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(15);
      const guard = setTimeout(() => {
        timer.stop();
        reject(new Error('done()-based task never completed'));
      }, 400);
      timer.add({
        id: 'd',
        totalRuns: 1,
        callback(_task: Task, done?: () => void): void {
          setTimeout(() => done?.(), 10);
        }
      });
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
        if (e.task!.id === 'd') {
          clearTimeout(guard);
          try {
            expect(e.task!.completed).toBe(true);
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));

  it('does not exceed totalRuns for a slow Promise task or fire completed early', async () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 100, precision: false, stopOnCompleted: true });
      let starts = 0;
      let finish!: () => void;
      const completedIds: string[] = [];
      const completed = vi.fn();
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => completedIds.push(e.task!.id));
      timer.on(Event.COMPLETED, completed);

      timer.add({
        id: 'once',
        totalRuns: 1,
        callback: (): Promise<void> => {
          starts++;
          return new Promise<void>((resolve) => {
            finish = resolve;
          });
        }
      });
      timer.add({ id: 'other', totalRuns: 20, callback: noop });

      timer.start();
      await vi.advanceTimersByTimeAsync(400); // 4 ticks before the promise settles

      expect(starts).toBe(1);
      expect(timer.get('once')!.currentRuns).toBe(1);
      expect(completedIds).toEqual([]);

      finish();
      await vi.advanceTimersByTimeAsync(100);

      expect(completedIds).toEqual(['once']);
      expect(completed).not.toHaveBeenCalled();
      expect(timer.state).toBe(State.RUNNING);
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not exceed totalRuns for a slow done()-style task or emit taskCompleted twice', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 100, precision: false, stopOnCompleted: true });
      let starts = 0;
      let finish!: () => void;
      const completedIds: string[] = [];
      const completed = vi.fn();
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => completedIds.push(e.task!.id));
      timer.on(Event.COMPLETED, completed);

      timer.add({
        id: 'once',
        totalRuns: 1,
        callback(_task: Task, done?: () => void): void {
          starts++;
          finish = done!;
        }
      });
      timer.add({ id: 'other', totalRuns: 20, callback: noop });

      timer.start();
      vi.advanceTimersByTime(400); // 4 ticks before done() is called

      expect(starts).toBe(1);
      expect(timer.get('once')!.currentRuns).toBe(1);
      expect(completedIds).toEqual([]);

      finish();
      finish(); // duplicate done() call must be ignored
      vi.advanceTimersByTime(100);

      expect(completedIds).toEqual(['once']);
      expect(completed).not.toHaveBeenCalled();
      expect(timer.state).toBe(State.RUNNING);
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports taskCompleted once when overlapping async runs finish after reaching totalRuns', async () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 100, precision: false, stopOnCompleted: true });
      const finishers: Array<() => void> = [];
      const completedIds: string[] = [];
      const completed = vi.fn();
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => completedIds.push(e.task!.id));
      timer.on(Event.COMPLETED, completed);

      timer.add({
        id: 'twice',
        totalRuns: 2,
        callback: (): Promise<void> =>
          new Promise<void>((resolve) => {
            finishers.push(resolve);
          })
      });
      timer.add({ id: 'other', totalRuns: 20, callback: noop });

      timer.start();
      await vi.advanceTimersByTimeAsync(400); // 4 ticks; only 2 runs should start

      expect(finishers).toHaveLength(2);
      expect(timer.get('twice')!.currentRuns).toBe(2);
      expect(completedIds).toEqual([]);

      finishers[0]!();
      await Promise.resolve();
      finishers[1]!();
      await vi.advanceTimersByTimeAsync(100);

      expect(completedIds).toEqual(['twice']);
      expect(completed).not.toHaveBeenCalled();
      expect(timer.state).toBe(State.RUNNING);
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes on the next tick when totalRuns is lowered between runs', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 100, precision: false, stopOnCompleted: true });
      const taskCompleted = vi.fn();
      const completed = vi.fn();
      timer.on(Event.TASK_COMPLETED, taskCompleted);
      timer.on(Event.COMPLETED, completed);
      timer.add({ id: 'sync', totalRuns: 10, callback: noop });
      timer.start();
      vi.advanceTimersByTime(300);

      const task = timer.get('sync')!;
      task.totalRuns = 2;
      vi.advanceTimersByTime(300);

      expect(task.currentRuns).toBe(3);
      expect(taskCompleted).toHaveBeenCalledTimes(1);
      expect(completed).toHaveBeenCalledTimes(1);
      expect(timer.state).toBe(State.STOPPED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a run in flight when totalRuns is lowered, even after a duplicate done()', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 100, precision: false });
      const finishers: Array<() => void> = [];
      const taskCompleted = vi.fn();
      timer.on(Event.TASK_COMPLETED, taskCompleted);
      timer.add({
        id: 'slow',
        totalRuns: 10,
        callback(_task: Task, done?: () => void): void {
          finishers.push(done!);
        }
      });
      timer.start();
      vi.advanceTimersByTime(200); // two runs in flight

      finishers[0]!();
      finishers[0]!(); // must not count as the second run finishing
      timer.get('slow')!.totalRuns = 2;
      vi.advanceTimersByTime(300);
      expect(finishers).toHaveLength(2);
      expect(taskCompleted).not.toHaveBeenCalled();

      finishers[1]!();
      expect(taskCompleted).toHaveBeenCalledTimes(1);
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts failed runs as finished when totalRuns is lowered', async () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 100, precision: false, stopOnCompleted: true });
      const completedIds: string[] = [];
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => completedIds.push(e.task!.id));
      timer.add({
        id: 'throws',
        totalRuns: 10,
        callback(): void {
          throw new Error('sync');
        }
      });
      timer.add({
        id: 'rejects',
        totalRuns: 10,
        callback: (): Promise<void> => Promise.reject(new Error('async'))
      });
      timer.start();
      await vi.advanceTimersByTimeAsync(200);

      for (const task of timer.tasks) task.totalRuns = 1;
      await vi.advanceTimersByTimeAsync(100);

      expect(completedIds).toEqual(['throws', 'rejects']);
      expect(timer.state).toBe(State.STOPPED);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not complete before the last callback when a task listener restarts the timer', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 100, precision: false, stopOnCompleted: true });
      const calls: string[] = [];
      timer.once(Event.TASK, () => timer.start());
      timer.on(Event.TASK_COMPLETED, () => calls.push('taskCompleted'));
      timer.add({ id: 'once', totalRuns: 1, callback: () => void calls.push('callback') });
      timer.start();
      vi.advanceTimersByTime(300);

      expect(calls).toEqual(['callback', 'taskCompleted']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits taskError for a throwing callback', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(40);
      const taskError = new Error('boom');
      const task = new Task({
        id: 'err',
        totalRuns: 1,
        callback(): void {
          throw taskError;
        }
      });
      timer.add(task);
      timer.on(Event.TASK_ERROR, (e: ITaskTimerEvent) => {
        try {
          // taskError is consistent with every other event: timer + task present
          expect(e.timer).toBe(timer);
          expect(e.task).toBe(task);
          expect(e.error).toBe(taskError);
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));

  it('emits taskError for a rejected Promise', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(40);
      const taskError = new Error('rejected');
      const task = new Task({
        id: 'err-promise',
        totalRuns: 1,
        callback: (): Promise<unknown> => getPromise(taskError, 15)
      });
      timer.add(task);
      timer.on(Event.TASK_ERROR, (e: ITaskTimerEvent) => {
        try {
          expect(e.error).toBe(taskError);
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));

  it('swallows an unhandled task error by default (silentErrors true)', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(20); // silentErrors defaults to true
      let runs = 0;
      // throws, with no taskError listener — the error must NOT surface and the
      // timer must keep ticking.
      timer.add({
        id: 'quiet',
        callback(): void {
          runs++;
          throw new Error('quiet');
        }
      });
      timer.on(Event.TICK, () => {
        if (timer.tickCount === 2) {
          try {
            expect(runs).toBeGreaterThanOrEqual(1); // it ran and threw, silently
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));

  it('surfaces an unhandled task error as a TaskTimerError when silentErrors is false', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer({ interval: 20, silentErrors: false });
      const original = new Error('kaboom');
      let thrown = false;
      // throw exactly once, with no taskError listener → re-thrown on the next
      // turn as an uncaught exception. Capture it, then restore vitest's handlers.
      timer.add({
        id: 'boom',
        callback(): void {
          if (thrown) return;
          thrown = true;
          throw original;
        }
      });
      const prev = process.listeners('uncaughtException');
      process.removeAllListeners('uncaughtException');
      process.once('uncaughtException', (err) => {
        for (const l of prev) process.on('uncaughtException', l as (e: Error) => void);
        try {
          timer.stop();
          expect(err).toBeInstanceOf(TaskTimerError);
          expect((err as TaskTimerError).code).toBe(ErrorCode.TASK_ERROR);
          expect((err as TaskTimerError).cause).toBe(original);
          expect((err as TaskTimerError).message).toContain("'boom'");
          resolve();
        } catch (e) {
          reject(e);
        }
      });
      timer.start();
    }));

  it('counts an errored run toward totalRuns instead of running forever', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(15);
      let runs = 0;
      // throws every run; with no taskError listener the errors are swallowed
      // (silentErrors defaults true), but the runs must still honor totalRuns.
      timer.add({
        id: 'boom',
        totalRuns: 2,
        callback(): void {
          runs++;
          throw new Error('always');
        }
      });
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
        try {
          expect(e.task!.id).toBe('boom');
          expect(runs).toBe(2); // ran exactly totalRuns times despite throwing
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));
});

describe('TaskTimer re-entrancy', () => {
  it.each(['pause', 'stop', 'reset'] as const)(
    'skips pending tasks when a tick listener calls %s()',
    (action) => {
      vi.useFakeTimers();
      try {
        const timer = new TaskTimer({ interval: 20, precision: false });
        const callback = vi.fn();
        timer.add(callback);
        timer.once(Event.TICK, () => timer[action]());

        timer.start();
        vi.advanceTimersByTime(60);

        expect(callback).not.toHaveBeenCalled();
        expect(timer.taskRunCount).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it.each(['pause', 'stop', 'reset'] as const)(
    'skips later tasks when a task callback calls %s()',
    (action) => {
      vi.useFakeTimers();
      try {
        const timer = new TaskTimer({ interval: 20, precision: false });
        const first = vi.fn(() => {
          timer[action]();
        });
        const second = vi.fn();
        timer.add([first, second]);

        timer.start();
        vi.advanceTimersByTime(60);

        expect(first).toHaveBeenCalledOnce();
        expect(second).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it('runs pending tasks on the next tick after a listener pauses and resumes', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 20, precision: false });
      const callback = vi.fn();
      timer.add(callback);
      timer.once(Event.TICK, () => timer.pause().resume());

      timer.start();
      vi.advanceTimersByTime(20);
      expect(callback).not.toHaveBeenCalled();
      expect(timer.state).toBe(State.RUNNING);

      vi.advanceTimersByTime(20);
      expect(callback).toHaveBeenCalledOnce();
      expect(timer.tickCount).toBe(2);
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs later tasks only on the next tick when a task restarts the timer', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 20, precision: false });
      const second = vi.fn();
      let restarted = false;
      timer.add([
        () => {
          if (!restarted) {
            restarted = true;
            timer.start();
          }
        },
        second
      ]);

      timer.start();
      vi.advanceTimersByTime(20);
      expect(second).not.toHaveBeenCalled();
      expect(timer.tickCount).toBe(0);

      vi.advanceTimersByTime(20);
      expect(second).toHaveBeenCalledOnce();
      expect(timer.tickCount).toBe(1);
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not double-schedule when start() is called inside a tick', () => {
    vi.useFakeTimers();
    try {
      const timer = new TaskTimer({ interval: 20, precision: false });
      let ticks = 0;
      let restarted = false;
      timer.on(Event.TICK, () => {
        ticks++;
        if (!restarted) {
          restarted = true;
          timer.start(); // re-entrant restart from within the tick
        }
      });
      timer.start();
      vi.advanceTimersByTime(20); // first tick → triggers the re-entrant start()
      const baseline = ticks;
      vi.advanceTimersByTime(20); // exactly one interval later
      expect(ticks - baseline).toBe(1); // a single tick chain, not two
      timer.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('TaskTimer precision', () => {
  it('runs on schedule with precision disabled', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer({ interval: 50, precision: false, stopOnCompleted: true });
      timer.add({
        totalRuns: 3,
        callback(): void {
          block(60);
        }
      });
      timer.on(Event.STOPPED, () => {
        try {
          expect(timer.taskRunCount).toBe(3);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));

  it('catches up with setImmediate when blocked (precision enabled)', () =>
    new Promise<void>((resolve, reject) => {
      const totalRuns = 6;
      const interval = 40;
      const timer = new TaskTimer({ interval, precision: true, stopOnCompleted: true });
      let n = 0;
      timer.add({
        totalRuns,
        removeOnCompleted: true,
        callback(): void {
          n++;
          // block longer than the interval except on runs 3 and 5, so those
          // two have to catch up via setImmediate.
          if (n !== 3 && n !== 5) block(interval + 30);
        }
      });
      timer.on(Event.COMPLETED, () => {
        try {
          expect(timer.taskRunCount).toBe(totalRuns);
        } catch (err) {
          reject(err);
        }
      });
      timer.on(Event.STOPPED, () => {
        try {
          // removeOnCompleted removes the task after stop() returns, so it is
          // still present while the STOPPED event fires.
          expect(timer.taskCount).toBe(1);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));
});

describe('TaskTimer scheduling & timing details', () => {
  it('honors tickDelay and tickInterval for the first run', () =>
    new Promise<void>((resolve, reject) => {
      // tickDelay 2, tickInterval 3 → first eligible tick is 5:
      // tickCount(5) > tickDelay(2) and (5 - 2) % 3 === 0.
      const timer = new TaskTimer({ interval: 30, stopOnCompleted: true });
      timer.add({
        id: 's',
        tickDelay: 2,
        tickInterval: 3,
        totalRuns: 1,
        callback(task: Task): void {
          try {
            expect(task.currentRuns).toBe(1);
            expect(timer.tickCount).toBe(5);
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.on(Event.STOPPED, () => resolve());
      timer.start();
    }));

  it('freezes a task time window: started is the first run, stopped the last', () =>
    new Promise<void>((resolve, reject) => {
      const interval = 40;
      const timer = new TaskTimer({ interval, stopOnCompleted: true });
      timer.add({ id: 'm', tickInterval: 1, totalRuns: 3, callback: noop });
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
        const t = e.task!.time;
        try {
          // ~2 intervals between first and last of 3 runs → elapsed clearly > 0
          expect(t.started).toBeGreaterThan(0);
          expect(t.stopped).toBeGreaterThanOrEqual(t.started);
          expect(t.elapsed).toBeGreaterThan(interval);
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));

  it('reports a positive, growing elapsed for a running (incomplete) task', () =>
    // regression for #12: while running, task.time.elapsed was `stopped - started`
    // with stopped still 0, so it came out negative. It should count up live.
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(30);
      timer.add({ id: 'r', tickInterval: 1, callback: noop }); // unlimited → never completes
      timer.on(Event.TICK, () => {
        try {
          if (timer.tickCount === 2) {
            const t = timer.get('r')!.time;
            expect(t.started).toBeGreaterThan(0);
            expect(t.stopped).toBe(0); // not completed
            expect(t.elapsed).toBeGreaterThan(0); // live, not negative
            timer.stop();
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));

  it('reports a growing elapsed time while running', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(30);
      timer.add({ id: 't', callback: noop });
      timer.on(Event.TICK, () => {
        try {
          if (timer.tickCount === 2) {
            expect(timer.state).toBe(State.RUNNING);
            expect(timer.time.stopped).toBe(0);
            // elapsed is measured live (not frozen) while running
            expect(timer.time.elapsed).toBeGreaterThan(0);
            timer.stop();
            resolve();
          }
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));

  it('runs a deferred task after a same-tick synchronous task', () =>
    new Promise<void>((resolve, reject) => {
      const order: string[] = [];
      const timer = new TaskTimer(40);
      // deferred task is registered first but should run last on the tick.
      timer.add({
        id: 'imm',
        defer: true,
        totalRuns: 1,
        callback: (): void => {
          order.push('imm');
        }
      });
      timer.add({
        id: 'sync',
        totalRuns: 1,
        callback: (): void => {
          order.push('sync');
        }
      });
      timer.on(Event.TASK_COMPLETED, (e: ITaskTimerEvent) => {
        if (e.task!.id === 'imm') {
          try {
            expect(order).toEqual(['sync', 'imm']);
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));

  it('does not complete a done()-style task until done() is called', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(30);
      let completed = false;
      // 2-arg callback that never calls done(): the task must stay incomplete.
      timer.add({
        id: 'pending',
        totalRuns: 1,
        callback: (_t: Task, _done?: () => void): void => undefined
      });
      timer.on(Event.TASK_COMPLETED, () => {
        completed = true;
      });
      timer.start();
      setTimeout(() => {
        try {
          expect(completed).toBe(false);
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      }, 200);
    }));

  it('stops scheduling further ticks after stop()', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(30);
      timer.add({ id: 't', callback: noop });
      timer.on(Event.TICK, () => {
        if (timer.tickCount === 2) {
          timer.stop();
          const frozen = timer.tickCount;
          setTimeout(() => {
            try {
              expect(timer.tickCount).toBe(frozen);
              expect(timer.state).toBe(State.STOPPED);
              resolve();
            } catch (err) {
              reject(err);
            }
          }, 120);
        }
      });
      timer.start();
    }));

  it('does not stop after completion unless stopOnCompleted is set', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(30); // stopOnCompleted defaults to false
      let completedAt = 0;
      timer.add({ id: 'one', tickInterval: 1, totalRuns: 1, callback: noop });
      timer.on(Event.COMPLETED, () => {
        completedAt = timer.tickCount;
      });
      timer.start();
      // check well after completion: the timer must keep ticking (not stop).
      setTimeout(() => {
        try {
          expect(completedAt).toBeGreaterThan(0);
          expect(timer.state).toBe(State.RUNNING);
          expect(timer.tickCount).toBeGreaterThan(completedAt);
          timer.stop();
          resolve();
        } catch (err) {
          reject(err);
        }
      }, 150);
    }));

  it('keeps completion accounting correct when a completed task is removed', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer({ interval: 30, stopOnCompleted: true });
      // 'a' completes first and removes itself (decrementing the completed
      // count); 'b' completing later must still trigger COMPLETED.
      timer.add({
        id: 'a',
        tickInterval: 1,
        totalRuns: 1,
        removeOnCompleted: true,
        callback: noop
      });
      timer.add({ id: 'b', tickInterval: 1, totalRuns: 3, callback: noop });
      timer.on(Event.COMPLETED, () => {
        try {
          expect(timer.taskRunCount).toBe(4);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
      timer.start();
    }));
});

describe('TaskTimer hardening', () => {
  it('clamps and sanitizes out-of-range / wrong-typed task options', () => {
    const t = new Task({ id: 'x', tickInterval: -5, tickDelay: -3, totalRuns: -1, callback: noop });
    expect(t.tickInterval).toBe(1); // min 1
    expect(t.tickDelay).toBe(0); // min 0
    expect(t.totalRuns).toBe(0); // min 0

    // non-finite numbers fall back to their defaults
    const t2 = new Task({
      id: 'y',
      tickInterval: Number.NaN,
      tickDelay: Number.POSITIVE_INFINITY,
      callback: noop
    });
    expect(t2.tickInterval).toBe(1);
    expect(t2.tickDelay).toBe(0);

    // wrong-typed booleans coerce to defaults via the setters
    const t3 = new Task({
      id: 'z',
      enabled: 'yes' as any,
      defer: 1 as any,
      lead: null as any,
      callback: noop
    });
    expect(t3.enabled).toBe(true);
    expect(t3.defer).toBe(false);
    expect(t3.lead).toBe(false);
  });

  it('clamps the timer interval and ignores non-finite values', () => {
    expect(new TaskTimer(5).interval).toBe(20); // min 20
    expect(new TaskTimer(Number.NaN).interval).toBe(1000); // default
    expect(new TaskTimer(Number.POSITIVE_INFINITY).interval).toBe(1000);
    const t = new TaskTimer();
    t.interval = -100;
    expect(t.interval).toBe(20);
  });

  it('safely removes a task from within a tick', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer(15);
      let bRuns = 0;
      timer.add({
        id: 'a',
        callback(): void {
          if (timer.get('b')) timer.remove('b');
        }
      });
      timer.add({
        id: 'b',
        callback(): void {
          bRuns++;
        }
      });
      timer.on(Event.TICK, () => {
        if (timer.tickCount === 3) {
          try {
            expect(timer.get('b')).toBeUndefined();
            expect(bRuns).toBeLessThanOrEqual(1); // removed on the first tick
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));

  it('stopOnCompleted does not stop while an unlimited task remains', () =>
    new Promise<void>((resolve, reject) => {
      const timer = new TaskTimer({ interval: 15, stopOnCompleted: true });
      let completedFired = false;
      timer.add({ id: 'limited', totalRuns: 1, callback: noop });
      timer.add({ id: 'forever', callback: noop }); // unlimited → never completes
      timer.on(Event.COMPLETED, () => {
        completedFired = true;
      });
      timer.on(Event.TICK, () => {
        if (timer.tickCount === 4) {
          try {
            expect(timer.state).toBe(State.RUNNING); // still running
            expect(completedFired).toBe(false);
            timer.stop();
            resolve();
          } catch (err) {
            reject(err);
          }
        }
      });
      timer.start();
    }));
});
