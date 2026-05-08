import { exec } from 'child_process';
import { ChiliConnection } from '../src/index';

const process0 = exec('j -p 1999');
const chili0 = new ChiliConnection({ port: 1999 });


afterAll(() => {
  process0.kill()
});

test('connect to chilin without credentials', done => {
  chili0.connect(err => {
    expect(err).toBe(null);
    chili0.sync('sum range 10', (_, res) => {
      expect(res).toStrictEqual(45);
      done();
    });
  });
});

test('sync', done => {
  chili0.sync('18', (_, res) => {
    expect(res).toBe(18);
    done();
  });
});

test('async', done => {
  chili0.asyn('18', () => {
    done();
  });
});

test('lost connection while querying', done => {
  const process1 = exec('j -p 1998');
  setTimeout(() => {
    const chili1 = new ChiliConnection({ port: 1998 });
    chili1.connect(err => {
      expect(err).toBe(null);
      chili1.sync('exit 0', (err, _res) => {
        expect(err.message).toBe('LOST_CONNECTION');
        process1.kill();
        done();
      });
    });
  }, 10);
});
