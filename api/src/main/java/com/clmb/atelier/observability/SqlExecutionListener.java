package com.clmb.atelier.observability;

import org.hibernate.SessionEventListener;
import org.springframework.web.context.request.RequestAttributes;
import org.springframework.web.context.request.RequestContextHolder;

import java.util.concurrent.TimeUnit;

// Hibernate creates one listener per session and brackets each JDBC execution.
public final class SqlExecutionListener implements SessionEventListener {
    private long statementStartedAt;
    private long batchStartedAt;

    @Override
    public void jdbcExecuteStatementStart() {
        statementStartedAt = System.nanoTime();
    }

    @Override
    public void jdbcExecuteStatementEnd() {
        long elapsed = System.nanoTime() - statementStartedAt;
        var timers = operationTimers();
        if (timers != null) {
            timers.statement().record(elapsed, TimeUnit.NANOSECONDS);
        }
    }

    @Override
    public void jdbcExecuteBatchStart() {
        batchStartedAt = System.nanoTime();
    }

    @Override
    public void jdbcExecuteBatchEnd() {
        long elapsed = System.nanoTime() - batchStartedAt;
        var timers = operationTimers();
        if (timers != null) {
            timers.batch().record(elapsed, TimeUnit.NANOSECONDS);
        }
    }

    private SqlExecutionMetrics.OperationTimers operationTimers() {
        var request = RequestContextHolder.getRequestAttributes();
        if (request != null && request.getAttribute(SqlExecutionMetrics.REQUEST_TIMERS, RequestAttributes.SCOPE_REQUEST)
                instanceof SqlExecutionMetrics.OperationTimers timers) {
            return timers;
        }
        return null;
    }
}
