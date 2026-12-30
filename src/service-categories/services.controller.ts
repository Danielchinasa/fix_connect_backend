import { Controller, Get, Param, Query } from '@nestjs/common';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { ServiceCategoriesService } from './service-categories.service';

// Public alias for /service-categories so guests can browse /services without auth
@Controller('services')
export class ServicesController {
  constructor(private readonly service: ServiceCategoriesService) {}

  @Get()
  findAll(@Query() query: PaginationQueryDto) {
    return this.service.findAll(query);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }
}
