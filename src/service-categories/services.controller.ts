import { Controller, Get, Param } from '@nestjs/common';
import { ServiceCategoriesService } from './service-categories.service';

// Public alias for /service-categories so guests can browse /services without auth
@Controller('services')
export class ServicesController {
  constructor(private readonly service: ServiceCategoriesService) {}

  @Get()
  findAll() {
    return this.service.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.service.findOne(id);
  }
}
