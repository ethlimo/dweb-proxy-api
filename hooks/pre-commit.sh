#!/usr/bin/env bash
CHANGED_FILES=$(git diff --cached --name-only --diff-filter=ACM -- '*.ts')
if [ -n "$CHANGED_FILES" ]; then
    npx prettier -w $CHANGED_FILES
    git add $CHANGED_FILES
fi
