'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class OperationJournal {
    constructor({ directory, identity }) {
        if (typeof directory !== 'string' ||
            !path.isAbsolute(directory) ||
            typeof identity !== 'string' ||
            !identity.trim()) {
            throw new Error('Invalid operation journal configuration');
        }

        this.directory = directory;
        this.owned = false;

        const key = crypto
            .createHash('sha256')
            .update(identity)
            .digest('hex');

        this.file = path.join(directory, `${key}.pending`);

        fs.mkdirSync(directory, {
            recursive: true,
            mode: 0o700
        });
    }

    #syncDirectory() {
        const fd = fs.openSync(this.directory, 'r');

        try {
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
    }

    isBlocked() {
        try {
            fs.lstatSync(this.file);
            return true;
        } catch (error) {
            if (error.code === 'ENOENT') {
                return false;
            }

            throw error;
        }
    }

    begin(operation) {
        if (!['START', 'STOP'].includes(operation)) {
            throw new Error('Invalid journal operation');
        }

        let fd;

        try {
            fd = fs.openSync(this.file, 'wx', 0o600);
        } catch (error) {
            if (error.code === 'EEXIST') {
                throw new Error(
                    'Unresolved appliance operation requires review'
                );
            }

            throw error;
        }

        try {
            fs.writeFileSync(fd, JSON.stringify({
                operation,
                startedAt: new Date().toISOString()
            }) + '\n');

            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }

        this.#syncDirectory();
        this.owned = true;
    }

    complete() {
        if (!this.owned) {
            throw new Error('Cannot clear a journal from an earlier operation');
        }
        this.owned = false;
        fs.unlinkSync(this.file);
        this.#syncDirectory();
    }
}

module.exports = { OperationJournal };
