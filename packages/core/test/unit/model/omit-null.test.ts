import type { ModelStatic, Sequelize } from '@sequelize/core';
import { DataTypes } from '@sequelize/core';
import { expect } from 'chai';
import sinon from 'sinon';
import { createSequelizeInstance, sequelize } from '../../support.js';

describe('Model options.omitNull', () => {
  afterEach(() => {
    sinon.restore();
  });

  function defineUser(sequelizeInstance: Sequelize, omitNull?: boolean): ModelStatic {
    return sequelizeInstance.define(
      'User',
      {
        name: DataTypes.STRING,
        nullableColumn: DataTypes.STRING,
      },
      omitNull === undefined ? {} : { omitNull },
    );
  }

  // Captures the queries instead of running them
  function stubQueries(
    sequelizeInstance: Sequelize,
    User: ModelStatic,
    captured?: Array<{ sql: string; bind: unknown }>,
  ): string[] {
    const queries: string[] = [];
    sinon.stub(sequelizeInstance, 'queryRaw').callsFake(async (sql, options) => {
      queries.push(sql);
      captured?.push({ sql, bind: options?.bind });

      // The typings of queryRaw don't cover the instance being returned when "instance" is set
      return [options?.instance ?? User.build(), 1] as any;
    });

    return queries;
  }

  // Returns the columns written by the only INSERT or UPDATE query, ignoring RETURNING / OUTPUT clauses
  function getWrittenColumns(queries: string[]): string {
    const writeQueries = queries.filter(query => /\b(INSERT INTO|UPDATE)\b/.test(query));
    expect(writeQueries).to.have.length(1);

    const match =
      /INSERT INTO \S+ \(([^)]*)\)/.exec(writeQueries[0]) ??
      /UPDATE \S+ SET (.+?) (?:OUTPUT|WHERE)\b/.exec(writeQueries[0]);
    expect(match, `unexpected query: ${writeQueries[0]}`).to.exist;

    return match?.[1] ?? '';
  }

  // Asserts the conflict-update clause (not just the insert column list)
  // assigns deletedAt the null restore value, whether that value is bound,
  // interpolated, or taken from the proposed insert row (EXCLUDED).
  function expectDeletedAtAssignedInUpdateClause(sql: string, bind: unknown): void {
    const updateClause =
      /DO UPDATE SET (.+?)(?: RETURNING|;|$)/.exec(sql)?.[1] ??
      /ON DUPLICATE KEY UPDATE (.+?);?$/.exec(sql)?.[1] ??
      /WHEN MATCHED THEN UPDATE SET (.+?) WHEN NOT MATCHED/.exec(sql)?.[1] ??
      /UPDATE \S+ SET (.+?) WHERE\b/.exec(sql)?.[1];
    expect(updateClause, `no update clause in query: ${sql}`).to.exist;

    const assignment =
      /deletedAt["`\]]?\s*=\s*(EXCLUDED\.["`]?deletedAt["`]?|NULL|\$(sequelize_\d+))/i.exec(
        updateClause ?? '',
      );
    expect(assignment, `deletedAt is not assigned in update clause: ${updateClause}`).to.exist;

    if (assignment?.[2]) {
      // Bound restore value, e.g. Oracle's UPDATE ... SET "deletedAt"=$sequelize_4
      expect((bind as Record<string, unknown>)?.[assignment[2]]).to.equal(null);
    } else if (assignment?.[1]?.toUpperCase().startsWith('EXCLUDED')) {
      // The proposed insert row carries the null restore value as a bind.
      expect(Object.values((bind as Record<string, unknown>) ?? {})).to.include(null);
    }
    // Otherwise NULL is interpolated directly in the assignment (MSSQL/Db2).
  }

  it('omits null values when creating a record', async () => {
    const User = defineUser(sequelize, true);
    const queries = stubQueries(sequelize, User);

    await User.create({ name: 'John', nullableColumn: null });

    const columns = getWrittenColumns(queries);
    expect(columns).to.include('name');
    expect(columns).not.to.include('nullableColumn');
  });

  it('omits null values when saving changes to a record', async () => {
    const User = defineUser(sequelize, true);
    const queries = stubQueries(sequelize, User);

    const user = User.build(
      { id: 1, name: 'John', nullableColumn: 'value' },
      { isNewRecord: false },
    );
    user.set({ name: 'Jane', nullableColumn: null });
    await user.save();

    const columns = getWrittenColumns(queries);
    expect(columns).to.include('name');
    expect(columns).not.to.include('nullableColumn');
  });

  it('omits null values in Model.update', async () => {
    const User = defineUser(sequelize, true);
    const queries = stubQueries(sequelize, User);

    await User.update({ name: 'Jane', nullableColumn: null }, { where: { id: 1 } });

    const columns = getWrittenColumns(queries);
    expect(columns).to.include('name');
    expect(columns).not.to.include('nullableColumn');
  });

  it('is overridden by the omitNull option of the call', async () => {
    const User = defineUser(sequelize, true);
    const queries = stubQueries(sequelize, User);

    await User.create({ name: 'John', nullableColumn: null }, { omitNull: false });

    expect(getWrittenColumns(queries)).to.include('nullableColumn');
  });

  it('overrides the omitNull option of the Sequelize instance', async () => {
    const omitNullSequelize = createSequelizeInstance({ omitNull: true });
    const User = defineUser(omitNullSequelize, false);
    const queries = stubQueries(omitNullSequelize, User);

    await User.create({ name: 'John', nullableColumn: null });

    expect(getWrittenColumns(queries)).to.include('nullableColumn');
  });

  it('still writes deletedAt when upserting a paranoid model, so soft-deleted rows are restored', async () => {
    if (!sequelize.dialect.supports.upserts) {
      return;
    }

    const User = sequelize.define(
      'User',
      {
        name: DataTypes.STRING,
        nullableColumn: DataTypes.STRING,
      },
      { paranoid: true, omitNull: true },
    );
    const captured: Array<{ sql: string; bind: unknown }> = [];
    const queries = stubQueries(sequelize, User, captured);

    await User.upsert({ id: 1, name: 'John' });

    const sql = queries.join('\n');
    // The MySQL/MariaDB update clause interpolates the insert values, so a
    // deletedAt stripped from the insert hash would surface as "undefined".
    expect(sql).not.to.include('undefined');

    const match = /INSERT INTO \S+ \(([^)]*)\)/.exec(sql) ?? /THEN INSERT \(([^)]*)\)/.exec(sql);
    expect(match, `unexpected query: ${sql}`).to.exist;
    expect(match?.[1]).to.include('deletedAt');
    // Writing deletedAt on insert is not enough: the conflict-update clause
    // must assign it too, or a soft-deleted row is updated but not restored.
    // This covers Oracle, whose upsertQuery builds that clause with
    // updateQuery, which omitNull would otherwise strip the null from.
    expect(captured).to.have.length(1);
    expectDeletedAtAssignedInUpdateClause(captured[0].sql, captured[0].bind);
  });

  it('does not let the auto-added deletedAt steer upsert conflict-target inference', async () => {
    if (!sequelize.dialect.supports.upserts) {
      return;
    }

    const User = sequelize.define(
      'User',
      {
        name: DataTypes.STRING,
        email: DataTypes.STRING,
      },
      {
        paranoid: true,
        omitNull: true,
        indexes: [{ unique: true, fields: ['email', 'deletedAt'] }],
      },
    );
    const captured: Array<{ sql: string; bind: unknown }> = [];
    stubQueries(sequelize, User, captured);

    // Only "name" is updated, so the (email, deletedAt) unique index must not
    // become the conflict target just because upsert adds deletedAt to the
    // update values to restore soft-deleted rows: the primary key stays it.
    await User.upsert({ id: 1, name: 'John' }, { fields: ['name'] });

    expect(captured).to.have.length(1);
    const { sql, bind } = captured[0];

    const conflictTarget = /ON CONFLICT \(([^)]*)\)/.exec(sql)?.[1];
    if (conflictTarget !== undefined) {
      // PostgreSQL/SQLite
      expect(conflictTarget).to.include('id');
      expect(conflictTarget).not.to.include('email');
      expect(conflictTarget).not.to.include('deletedAt');
    } else if (sql.includes('WHEN MATCHED')) {
      // MSSQL/Db2 MERGE: the match condition is the conflict target.
      const matchCondition = / ON (.+?) WHEN MATCHED/.exec(sql)?.[1] ?? '';
      expect(matchCondition).to.include('id');
      expect(matchCondition).not.to.include('email');
    } else if (sequelize.dialect.name === 'oracle') {
      // Oracle: the update is matched by primary key, not by the unique index.
      expect(sql).to.match(/UPDATE \S+ SET .+ WHERE "id" =/);
      expect(sql).not.to.include('"email" =');
    }
    // MySQL/MariaDB have no explicit conflict target in the generated SQL.

    // deletedAt is excluded from inference only: it is still assigned in the
    // update clause, so the row is restored on conflict.
    expectDeletedAtAssignedInUpdateClause(sql, bind);
  });

  it('defaults to the omitNull option of the Sequelize instance', async () => {
    const omitNullSequelize = createSequelizeInstance({ omitNull: true });
    const User = defineUser(omitNullSequelize);
    const queries = stubQueries(omitNullSequelize, User);

    await User.create({ name: 'John', nullableColumn: null });

    expect(getWrittenColumns(queries)).not.to.include('nullableColumn');
  });
});
