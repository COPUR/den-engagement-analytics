# Stage 5. Repo: COPUR/den-engagement-analytics (merged DEN-68 #1 @aa0e9dea)
#   POST /v1/collection-jobs, GET /v1/collection-jobs/{jobId}, GET /v1/publications/{publicationId}/engagement, GET /v1/platforms/summary
# Topic: den.analytics.snapshot.recorded.v1
# Kaneo: DEN-60, DEN-68
@mvp @den @DEN-S5 @UC-NEWS-18 @UC-NEWS-28
Feature: Scheduled engagement collection per platform
  As the EV News editor
  I want views, likes, comments, shares and reach pulled on a schedule from official APIs
  So that I can see what works on each platform

  Background:
    Given the "DEN" acceptance stack is running in Testcontainers
    And publication "PUB-1" exists on platforms "youtube,x,tiktok,instagram" in dry-run

  @p1 @e2e @mvp-v0.2
  Scenario: Collection job records a snapshot per platform
    When the scheduled engagement collection runs for publication "PUB-1"
    Then an event "den.analytics.snapshot.recorded.v1" is published
    And publication "PUB-1" shows views, likes, comments, shares and reach per platform

  @p1 @regression @mvp-v0.3
  Scenario: Platform rate limit defers the pull instead of failing the job
    Given platform "x" answers with status 429
    When the scheduled engagement collection runs for publication "PUB-1"
    Then the pull for platform "x" is rescheduled
