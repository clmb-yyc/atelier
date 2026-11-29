package com.clmb.atelier.observability;

import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.Timer;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.hibernate.cfg.SessionEventSettings;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.hibernate.autoconfigure.HibernatePropertiesCustomizer;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.HandlerMapping;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(name = "atelier.metrics.logging.enabled", havingValue = "true")
class SqlExecutionMetrics implements WebMvcConfigurer {
    static final String EXECUTION_METRIC = "atelier.sql.execution";
    static final String REQUEST_TIMERS = SqlExecutionMetrics.class.getName() + ".timers";

    private final MeterRegistry metrics;
    private final Map<Operation, OperationTimers> operations = new ConcurrentHashMap<>();

    SqlExecutionMetrics(MeterRegistry metrics) {
        this.metrics = metrics;
    }

    @Bean
    HibernatePropertiesCustomizer sqlExecutionListener() {
        return properties -> properties.put(SessionEventSettings.AUTO_SESSION_EVENTS_LISTENER,
                SqlExecutionListener.class.getName());
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(new HandlerInterceptor() {
            @Override
            public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
                // Use only mapped route templates to avoid recording resource IDs or raw URLs.
                if (handler instanceof HandlerMethod
                        && request.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE) instanceof String route) {
                    var operation = new Operation(request.getMethod(), route);
                    request.setAttribute(REQUEST_TIMERS, operations.computeIfAbsent(operation, SqlExecutionMetrics.this::timers));
                }
                return true;
            }
        }).addPathPatterns("/api/**");
    }

    private OperationTimers timers(Operation operation) {
        return new OperationTimers(timer(operation, "statement"), timer(operation, "batch"));
    }

    private Timer timer(Operation operation, String kind) {
        return metrics.timer(EXECUTION_METRIC, "method", operation.method(), "uri", operation.route(), "kind", kind);
    }

    private record Operation(String method, String route) {}

    record OperationTimers(Timer statement, Timer batch) {}
}
